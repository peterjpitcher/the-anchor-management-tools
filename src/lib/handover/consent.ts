/**
 * The consent copy (SW-18). The database records every stop and lifted stop as a dated event and
 * applies the new app's, latest event first. An event never opts anyone in: lifting a stop only
 * removes the stop.
 */
import { createAdminClient } from '@/lib/supabase/admin'

export interface ConsentEvent {
  id: string
  channel: 'sms' | 'whatsapp' | 'email'
  address: string
  scope: 'all' | 'marketing'
  kind: 'stop' | 'lifted'
  occurredAt: string
  reason?: string
}

const PAGE_SIZE = 500
/** A row is offered once it is this old, so a slower write cannot slip in behind the cursor. */
const SETTLE_MS = 30_000

type EventRow = {
  seq: number; channel: ConsentEvent['channel']; address: string; scope: ConsentEvent['scope']
  kind: ConsentEvent['kind']; reason: string | null; occurred_at: string
}

export async function listConsentEvents(
  after: number,
  now: Date = new Date(),
): Promise<{ events: ConsentEvent[]; cursor: number; hasMore: boolean }> {
  // The table arrives with the hand-over migration, so it is not in the generated types yet.
  const db = createAdminClient() as unknown as import('@supabase/supabase-js').SupabaseClient
  const { data, error } = await db
    .from('handover_consent_events')
    .select('seq, channel, address, scope, kind, reason, occurred_at')
    .eq('origin', 'here')
    .gt('seq', after)
    .lt('created_at', new Date(now.getTime() - SETTLE_MS).toISOString())
    .order('seq', { ascending: true })
    .limit(PAGE_SIZE)
  if (error) throw new Error(error.message)

  const rows = (data ?? []) as EventRow[]
  return {
    events: rows.map((row) => ({
      id: `old:${row.seq}`,
      channel: row.channel,
      address: row.address,
      scope: row.scope,
      kind: row.kind,
      occurredAt: row.occurred_at,
      ...(row.reason ? { reason: row.reason } : {}),
    })),
    cursor: rows.length ? rows[rows.length - 1].seq : after,
    hasMore: rows.length === PAGE_SIZE,
  }
}

export async function applyConsentEvent(event: ConsentEvent): Promise<string> {
  const db = createAdminClient() as unknown as import('@supabase/supabase-js').SupabaseClient
  const { data, error } = await db.rpc('handover_apply_consent_event', {
    p_origin_id: event.id,
    p_channel: event.channel,
    p_address: event.channel === 'email' ? event.address.toLowerCase() : event.address,
    p_scope: event.scope,
    p_kind: event.kind,
    p_occurred_at: event.occurredAt,
    p_reason: event.reason ?? null,
  })
  if (error) throw new Error(error.message)
  return String(data)
}
