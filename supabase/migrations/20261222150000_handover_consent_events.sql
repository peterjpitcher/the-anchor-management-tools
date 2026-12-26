-- Hand-over to the rebuilt app (SW-18): every stop and lifted stop as a dated event.
-- Additive only: one new table, two triggers that record, one function that applies the new
-- app's events. Nothing existing is altered. Apply before HANDOVER_CONSENT_COPY is set.

BEGIN;

CREATE TABLE public.handover_consent_events (
  seq         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel     text NOT NULL CHECK (channel IN ('sms', 'whatsapp', 'email')),
  address     text NOT NULL,
  scope       text NOT NULL CHECK (scope IN ('all', 'marketing')),
  kind        text NOT NULL CHECK (kind IN ('stop', 'lifted')),
  reason      text,
  occurred_at timestamptz NOT NULL,
  origin      text NOT NULL CHECK (origin IN ('here', 'newApp')),
  origin_id   text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX handover_consent_events_address_idx
  ON public.handover_consent_events (channel, address, scope, occurred_at DESC);

ALTER TABLE public.handover_consent_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.handover_consent_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.handover_consent_events TO service_role;

CREATE FUNCTION public.handover_note_consent(
  p_channel text, p_address text, p_scope text, p_kind text, p_reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
BEGIN
  IF p_address IS NULL OR btrim(p_address) = '' THEN RETURN; END IF;
  -- An event being applied from the new app is already recorded, and must not be sent back.
  IF current_setting('app.handover_consent_apply', true) = 'on' THEN RETURN; END IF;
  INSERT INTO public.handover_consent_events (channel, address, scope, kind, reason, occurred_at, origin)
  VALUES (p_channel, p_address, p_scope, p_kind, p_reason, clock_timestamp(), 'here');
END $$;

CREATE FUNCTION public.handover_customer_consent_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_old_sms text; v_old_whatsapp text;
  v_old_sms_m timestamptz; v_old_whatsapp_m timestamptz; v_old_email_m timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_old_sms := OLD.sms_status; v_old_whatsapp := OLD.whatsapp_status;
    v_old_sms_m := OLD.marketing_sms_opted_out_at;
    v_old_whatsapp_m := OLD.marketing_whatsapp_opted_out_at;
    v_old_email_m := OLD.marketing_email_opted_out_at;
  END IF;

  -- A number never consented to (a walk-in saved as deactivated) is not a stop, so a new row
  -- only counts when the person themselves opted out.
  IF NEW.sms_status IS DISTINCT FROM v_old_sms THEN
    IF NEW.sms_status = 'opted_out' OR (TG_OP = 'UPDATE' AND NEW.sms_status = 'sms_deactivated') THEN
      PERFORM public.handover_note_consent('sms', NEW.mobile_e164, 'all', 'stop', NEW.sms_status);
    ELSIF v_old_sms IN ('opted_out', 'sms_deactivated') THEN
      PERFORM public.handover_note_consent('sms', NEW.mobile_e164, 'all', 'lifted', NULL);
    END IF;
  END IF;

  IF NEW.whatsapp_status IS DISTINCT FROM v_old_whatsapp THEN
    IF NEW.whatsapp_status = 'opted_out' THEN
      PERFORM public.handover_note_consent('whatsapp', NEW.mobile_e164, 'all', 'stop', NEW.whatsapp_status);
    ELSIF v_old_whatsapp = 'opted_out' THEN
      PERFORM public.handover_note_consent('whatsapp', NEW.mobile_e164, 'all', 'lifted', NULL);
    END IF;
  END IF;

  IF (NEW.marketing_sms_opted_out_at IS NULL) IS DISTINCT FROM (v_old_sms_m IS NULL) THEN
    PERFORM public.handover_note_consent('sms', NEW.mobile_e164, 'marketing',
      CASE WHEN NEW.marketing_sms_opted_out_at IS NULL THEN 'lifted' ELSE 'stop' END, NULL);
  END IF;
  IF (NEW.marketing_whatsapp_opted_out_at IS NULL) IS DISTINCT FROM (v_old_whatsapp_m IS NULL) THEN
    PERFORM public.handover_note_consent('whatsapp', NEW.mobile_e164, 'marketing',
      CASE WHEN NEW.marketing_whatsapp_opted_out_at IS NULL THEN 'lifted' ELSE 'stop' END, NULL);
  END IF;
  IF (NEW.marketing_email_opted_out_at IS NULL) IS DISTINCT FROM (v_old_email_m IS NULL) THEN
    PERFORM public.handover_note_consent('email', lower(btrim(NEW.email)), 'marketing',
      CASE WHEN NEW.marketing_email_opted_out_at IS NULL THEN 'lifted' ELSE 'stop' END, NULL);
  END IF;

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Recording the copy must never stop a STOP from being saved.
  RAISE WARNING 'handover consent event not recorded: %', SQLERRM;
  RETURN NULL;
END $$;

CREATE FUNCTION public.handover_email_suppression_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.handover_note_consent('email', lower(btrim(NEW.email)), 'all', 'stop', NEW.reason);
  ELSE
    PERFORM public.handover_note_consent('email', lower(btrim(OLD.email)), 'all', 'lifted', NULL);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'handover consent event not recorded: %', SQLERRM;
  RETURN NULL;
END $$;

CREATE TRIGGER handover_consent_events_customers
  AFTER INSERT OR UPDATE OF sms_status, whatsapp_status, marketing_sms_opted_out_at,
    marketing_whatsapp_opted_out_at, marketing_email_opted_out_at
  ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.handover_customer_consent_changed();

CREATE TRIGGER handover_consent_events_suppressions
  AFTER INSERT OR DELETE ON public.email_suppressions
  FOR EACH ROW EXECUTE FUNCTION public.handover_email_suppression_changed();

-- One event from the new app. The latest event for an address wins, a stop wins a tie, and
-- nothing here opts anyone in: lifting a stop only removes the stop.
CREATE FUNCTION public.handover_apply_consent_event(
  p_origin_id text, p_channel text, p_address text, p_scope text, p_kind text,
  p_occurred_at timestamptz, p_reason text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE v_seq bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_channel || ':' || p_address, 0));

  INSERT INTO public.handover_consent_events (channel, address, scope, kind, reason, occurred_at, origin, origin_id)
  VALUES (p_channel, p_address, p_scope, p_kind, p_reason, p_occurred_at, 'newApp', p_origin_id)
  ON CONFLICT (origin_id) DO NOTHING
  RETURNING seq INTO v_seq;
  IF v_seq IS NULL THEN RETURN 'duplicate'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.handover_consent_events e
    WHERE e.channel = p_channel AND e.address = p_address AND e.scope = p_scope AND e.seq <> v_seq
      AND (e.occurred_at > p_occurred_at
        OR (e.occurred_at = p_occurred_at AND e.kind = 'stop' AND p_kind = 'lifted'))
  ) THEN
    RETURN 'older';
  END IF;

  PERFORM set_config('app.handover_consent_apply', 'on', true);

  IF p_channel = 'sms' AND p_kind = 'stop' THEN
    UPDATE public.customers SET
      sms_status = CASE WHEN p_scope = 'all' AND sms_status IS DISTINCT FROM 'sms_deactivated' THEN 'opted_out' ELSE sms_status END,
      sms_opt_in = CASE WHEN p_scope = 'all' THEN false ELSE sms_opt_in END,
      sms_opted_out_at = CASE WHEN p_scope = 'all' THEN COALESCE(sms_opted_out_at, p_occurred_at) ELSE sms_opted_out_at END,
      marketing_sms_opt_in = false,
      marketing_sms_opted_out_at = COALESCE(marketing_sms_opted_out_at, p_occurred_at)
    WHERE mobile_e164 = p_address;
  ELSIF p_channel = 'sms' AND p_scope = 'all' THEN
    -- A deactivated number stays deactivated (SW-5).
    UPDATE public.customers SET sms_status = 'active'
    WHERE mobile_e164 = p_address AND sms_status = 'opted_out'
      AND COALESCE(sms_opted_out_at, marketing_sms_opted_out_at, '-infinity') <= p_occurred_at;
  ELSIF p_channel = 'sms' THEN
    UPDATE public.customers SET marketing_sms_opted_out_at = NULL
    WHERE mobile_e164 = p_address AND marketing_sms_opted_out_at <= p_occurred_at;
  ELSIF p_channel = 'whatsapp' AND p_kind = 'stop' THEN
    UPDATE public.customers SET
      whatsapp_status = CASE WHEN p_scope = 'all' THEN 'opted_out' ELSE whatsapp_status END,
      whatsapp_opt_in = CASE WHEN p_scope = 'all' THEN false ELSE whatsapp_opt_in END,
      whatsapp_opted_out_at = CASE WHEN p_scope = 'all' THEN COALESCE(whatsapp_opted_out_at, p_occurred_at) ELSE whatsapp_opted_out_at END,
      marketing_whatsapp_opt_in = false,
      marketing_whatsapp_opted_out_at = COALESCE(marketing_whatsapp_opted_out_at, p_occurred_at)
    WHERE mobile_e164 = p_address;
  ELSIF p_channel = 'whatsapp' AND p_scope = 'all' THEN
    UPDATE public.customers SET whatsapp_status = 'active'
    WHERE mobile_e164 = p_address AND whatsapp_status = 'opted_out'
      AND COALESCE(whatsapp_opted_out_at, marketing_whatsapp_opted_out_at, '-infinity') <= p_occurred_at;
  ELSIF p_channel = 'whatsapp' THEN
    UPDATE public.customers SET marketing_whatsapp_opted_out_at = NULL
    WHERE mobile_e164 = p_address AND marketing_whatsapp_opted_out_at <= p_occurred_at;
  ELSIF p_scope = 'all' AND p_kind = 'stop' THEN
    INSERT INTO public.email_suppressions (email, reason)
    VALUES (p_address, CASE WHEN p_reason IN ('bounce', 'complaint', 'suppression') THEN p_reason ELSE 'manual' END)
    ON CONFLICT (email) DO NOTHING;
  ELSIF p_scope = 'all' THEN
    DELETE FROM public.email_suppressions WHERE email = p_address AND updated_at <= p_occurred_at;
  ELSIF p_kind = 'stop' THEN
    UPDATE public.customers SET
      marketing_email_opt_in = false,
      marketing_email_opted_out_at = COALESCE(marketing_email_opted_out_at, p_occurred_at)
    WHERE lower(btrim(email)) = p_address;
  ELSE
    UPDATE public.customers SET marketing_email_opted_out_at = NULL
    WHERE lower(btrim(email)) = p_address AND marketing_email_opted_out_at <= p_occurred_at;
  END IF;

  PERFORM set_config('app.handover_consent_apply', 'off', true);
  RETURN 'applied';
END $$;

-- The feed the new app reads: only what happened here, oldest first.
CREATE FUNCTION public.handover_consent_events_after(p_after bigint, p_before timestamptz, p_limit integer)
RETURNS SETOF public.handover_consent_events
LANGUAGE sql STABLE SET search_path TO 'public', 'pg_catalog'
AS $$
  SELECT * FROM public.handover_consent_events
  WHERE origin = 'here' AND seq > p_after AND created_at < p_before
  ORDER BY seq
  LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION public.handover_consent_events_after(bigint, timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handover_consent_events_after(bigint, timestamptz, integer) TO service_role;

REVOKE ALL ON FUNCTION public.handover_note_consent(text, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handover_customer_consent_changed() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handover_email_suppression_changed() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handover_apply_consent_event(text, text, text, text, text, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handover_apply_consent_event(text, text, text, text, text, timestamptz, text) TO service_role;

COMMIT;
