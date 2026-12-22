/**
 * Tells the manager when the Sunday staff rota email could not go out because next
 * week's rota is missing, still a draft, or has changed since it was published.
 *
 * The rota-manager-alert cron that used to warn about this was retired on 18 September
 * 2026, so without this the Sunday email simply did not send and nobody was told.
 *
 * - Sent at most once per week (claimed in idempotency_keys), so a re-run of the cron
 *   does not send it again.
 * - Goes to the rota manager address from the single resolver
 *   (`src/lib/rota/manager-email.ts`). With no address configured, or when the send
 *   fails, the cron failure alert (`CRON_ALERT_EMAIL`) is used instead.
 * - Goes through sendEmail, so the email kill switches apply; a suspended send is not
 *   escalated, because it was stopped on purpose.
 * - Never throws.
 */

import { formatInTimeZone } from 'date-fns-tz';
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim,
} from '@/lib/api/idempotency';
import { reportCronFailure } from '@/lib/cron/alerting';
import { sendEmail } from '@/lib/email/emailService';
import { escapeHtml } from '@/lib/email/escape-html';
import { getAppUrl } from '@/lib/env';
import { settleRotaEmailLogWrite } from '@/lib/rota/email-log';
import { resolveRotaManagerEmail } from '@/lib/rota/manager-email';
import type { createAdminClient } from '@/lib/supabase/admin';

const CRON_NAME = 'rota-staff-email';
const CLAIM_TTL_HOURS = 7 * 24;

export type RotaNotReadyAlertOutcome =
  | 'sent'
  | 'already_sent'
  | 'suspended'
  | 'escalated'
  | 'failed';

function weekLabel(weekStart: string): string {
  // Midday UTC keeps the date the same in London whatever the season; the weekday
  // is computed, never assumed.
  return formatInTimeZone(new Date(`${weekStart}T12:00:00Z`), 'Europe/London', 'EEEE d MMMM yyyy');
}

export function buildRotaNotReadyEmail(input: {
  weekStart: string;
  state: string;
  reasons: string[];
}): { subject: string; html: string } {
  const label = weekLabel(input.weekStart);
  const subject = `Rota not sent to staff: week beginning ${label}`;
  const link = `${getAppUrl()}/rota?week=${encodeURIComponent(input.weekStart)}`;
  const reasons = input.reasons.length > 0
    ? input.reasons
    : ['The rota for this week is not ready to send.'];
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;">
      <p>The Sunday email that sends staff their shifts for the week beginning ${escapeHtml(label)} did not go out, because the rota is not ready.</p>
      <ul>
        ${reasons.map(reason => `<li>${escapeHtml(reason)}</li>`).join('\n        ')}
      </ul>
      <p>Publish the week and staff will get their shifts by email straight away.</p>
      <p><a href="${escapeHtml(link)}">Open the rota for this week</a></p>
    </div>`.trim();
  return { subject, html };
}

export async function alertManagerRotaNotReady(
  supabase: ReturnType<typeof createAdminClient>,
  input: { weekId: string | null; weekStart: string; state: string; reasons: string[] },
): Promise<RotaNotReadyAlertOutcome> {
  const key = `rota_staff_email_not_ready:${input.weekStart}`;
  const hash = computeIdempotencyRequestHash({ onceKey: key });
  let claimed = false;
  try {
    const claim = await claimIdempotencyKey(supabase, key, hash, CLAIM_TTL_HOURS);
    if (claim.state !== 'claimed') return 'already_sent';
    claimed = true;
  } catch (error) {
    // Could not tell whether it was already sent. A second warning is a smaller
    // problem than none, so carry on unclaimed.
    console.error('[rota] Could not claim the rota-not-ready alert; sending it unclaimed', {
      weekStart: input.weekStart,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const { subject, html } = buildRotaNotReadyEmail(input);
  const resolved = await resolveRotaManagerEmail(supabase);

  let outcome: RotaNotReadyAlertOutcome;
  let keepClaim = false;

  if ('error' in resolved) {
    const reported = await reportCronFailure(
      CRON_NAME,
      new Error(`Next week's rota was not sent to staff, and no rota manager email is configured to warn: ${resolved.error}`),
      { weekStart: input.weekStart, state: input.state, reasons: input.reasons },
    );
    outcome = reported ? 'escalated' : 'failed';
    keepClaim = reported;
  } else {
    let sent = false;
    let suspended = false;
    let uncertain = false;
    let errorMessage: string | null = null;
    try {
      const result = await sendEmail({ to: resolved.email, subject, html });
      sent = result.success;
      suspended = !sent && result.code === 'email_suspended';
      uncertain = !sent && result.uncertain === true;
      errorMessage = sent ? null : result.error ?? 'not sent';
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    await settleRotaEmailLogWrite(
      supabase.from('rota_email_log').insert({
        email_type: 'manager_alert',
        entity_type: 'rota_week',
        entity_id: input.weekId,
        to_addresses: [resolved.email],
        subject,
        status: sent ? 'sent' : 'failed',
        error_message: errorMessage,
      }),
      { type: 'manager_alert', entityId: input.weekId },
    );

    if (sent) {
      outcome = 'sent';
      keepClaim = true;
    } else if (suspended) {
      // Stopped on purpose by a kill switch: give the claim back so a later run, once
      // email is back on, can still warn.
      outcome = 'suspended';
    } else if (uncertain) {
      // It may have gone. Do not send it again automatically.
      outcome = 'failed';
      keepClaim = true;
    } else {
      const reported = await reportCronFailure(
        CRON_NAME,
        new Error(`Next week's rota was not sent to staff, and the warning to the rota manager failed: ${errorMessage}`),
        { weekStart: input.weekStart, state: input.state, reasons: input.reasons },
      );
      outcome = reported ? 'escalated' : 'failed';
      keepClaim = reported;
    }
  }

  if (claimed) {
    try {
      if (keepClaim) {
        await persistIdempotencyResponse(supabase, key, hash, { state: outcome }, CLAIM_TTL_HOURS);
      } else {
        await releaseIdempotencyClaim(supabase, key, hash);
      }
    } catch (error) {
      console.error('[rota] Could not settle the rota-not-ready alert claim', {
        weekStart: input.weekStart,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return outcome;
}
