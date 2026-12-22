import type { SupabaseClient } from '@supabase/supabase-js'
import { getGuestAppUrl } from '@/lib/env'
import { createGuestToken, hashGuestToken } from '@/lib/guest/tokens'
import { recordAnalyticsEvent } from '@/lib/analytics/events'
import { logger } from '@/lib/logger'
import { formatCancellationReason } from './cancellation-reasons'
import { isChristmasBookingType } from './christmas'
import { guestCancellationRefundNotice } from './deposit-terms'
import {
  applyPartySizeDepositTransition,
  PARTY_SIZE_DEPOSIT_COLUMNS,
  type PartySizeDepositTransitionBooking,
} from './staff-deposit-transitions'
import { carriedTurnaroundMs, moveBookingAssignmentToTables, readConfiguredTurnaroundMinutes } from './move-table'
import { guestIncreaseOverfillsKitchen } from './kitchen-pacing'
import { readTableBookingPartyLimit } from './party-limit'

export type TableManagePreviewResult = {
  state: 'ready' | 'blocked'
  reason?: string
  table_booking_id?: string
  customer_id?: string
  booking_reference?: string
  status?: string
  party_size?: number
  committed_party_size?: number
  special_requirements?: string | null
  booking_type?: string
  booking_purpose?: string
  start_datetime?: string | null
  end_datetime?: string | null
  table_id?: string | null
  table_ids?: string[]
  table_name?: string | null
  table_capacity?: number | null
  is_outside_seating?: boolean
  can_cancel?: boolean
  can_edit?: boolean
  /** True when this table is the table half of an event booking (BK-074): not changed here. */
  event_linked?: boolean
}

export type TableManageUpdateResult = {
  state: 'updated' | 'cancelled' | 'blocked'
  reason?: string
  table_booking_id?: string
  customer_id?: string
  status?: string
  old_party_size?: number
  new_party_size?: number
  committed_party_size?: number
  charge_request_id?: string | null
  charge_amount?: number | null
  /**
   * Set when the new size now owes a deposit: the link the guest is taken to straight after saving,
   * so they see what to pay rather than a bare "Booking updated" (BK-044).
   */
  deposit_payment_url?: string | null
}

/** The base for the guest's own links (/g/<token>/...): always the guest host, whatever the caller passed. */
function resolveGuestBaseUrl(): string {
  return getGuestAppUrl()
}

/**
 * When a manage or confirm link stops working: the booking start plus 48 hours.
 *
 * There used to be a `now + 30 days` cap on top of that, which silently broke the links on every
 * booking taken more than a month ahead. A 5 December sitting booked on 11 September went out with
 * a link that died on 11 October, seven weeks before the guest needed it, and six confirmations in
 * the last 90 days did exactly that. The cap protected nothing: the token is per booking, hashed,
 * single-customer and useless once the sitting is over, and the 48 hours past the start is what
 * stops it lingering.
 *
 * `now + 60 minutes` is the floor, so a booking taken for tonight still gets a usable link, and a
 * booking with no readable start falls back to 14 days rather than never expiring.
 */
function computeManageTokenExpiry(bookingStartIso?: string | null): string {
  const now = Date.now()
  const bookingPlus48Ms = bookingStartIso ? Date.parse(bookingStartIso) + 48 * 60 * 60 * 1000 : Number.NaN
  const fallbackMs = now + 14 * 24 * 60 * 60 * 1000

  const resolvedMs = Number.isFinite(bookingPlus48Ms)
    ? Math.max(bookingPlus48Ms, now + 60 * 60 * 1000)
    : fallbackMs

  return new Date(resolvedMs).toISOString()
}

function parseIsoDate(value?: string | null): Date | null {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function getThreeDayCommitTime(startAt: Date): Date {
  return new Date(startAt.getTime() - 3 * 24 * 60 * 60 * 1000)
}

async function findTableAssignment(
  supabase: SupabaseClient<any, 'public', any>,
  bookingId: string
): Promise<{ table_id: string; table_ids: string[]; table_name: string | null; table_capacity: number | null } | null> {
  const { data: assignments } = await supabase.from('booking_table_assignments')
    .select('table_id, table:tables!booking_table_assignments_table_id_fkey(id, table_number, name, capacity)')
    .eq('table_booking_id', bookingId)

  const rows = (assignments || [])
  if (rows.length === 0) return null

  const tables = rows
    .map((row) => {
      const t = Array.isArray(row.table) ? row.table[0] : row.table
      return t ? { id: t.id as string, name: (t.name || t.table_number || null) as string | null, capacity: Number(t.capacity || 0) } : null
    })
    .filter((t): t is { id: string; name: string | null; capacity: number } => t !== null)

  if (tables.length === 0) return null

  const totalCapacity = tables.reduce((sum, t) => sum + t.capacity, 0)
  const names = tables.map((t) => t.name).filter(Boolean)

  return {
    table_id: tables[0].id,
    table_ids: tables.map((t) => t.id),
    table_name: names.length > 0 ? names.join(' + ') : null,
    table_capacity: totalCapacity > 0 ? totalCapacity : null
  }
}

/**
 * Which token types may drive the manage flow.
 *
 * Defaults to 'manage' alone so every existing caller behaves exactly as before. The
 * 24-hour confirm link passes 'booking_confirm', because its "no, cancel my table" button
 * has to reach this same code path: that path owns freeing the table, the audit row and
 * the cancellation message, and a second cancel implementation would drift from it and
 * quietly stop releasing capacity.
 *
 * Widening this is not a widening of access. Both token types are per-booking, hashed,
 * expiring and tied to the same customer, and the confirm PAGE still demands
 * action_type = 'booking_confirm', so an old manage link cannot be used to answer.
 */
type ManageTokenActionType = 'manage' | 'booking_confirm'

/**
 * An expired link is told apart from a link that never worked.
 *
 * Both used to answer `invalid_token`, so a guest whose link had simply run out was told it "is
 * not valid", which reads as "you have the wrong link" and sends them looking for another email
 * instead of picking up the telephone.
 */
type ManageTokenLookup =
  | { ok: true; customer_id: string; table_booking_id: string }
  | { ok: false; reason: 'invalid_token' | 'expired_token' }

async function getTableManageTokenRow(
  supabase: SupabaseClient<any, 'public', any>,
  rawToken: string,
  allowedActionTypes: readonly ManageTokenActionType[] = ['manage']
): Promise<ManageTokenLookup> {
  const tokenHash = hashGuestToken(rawToken)

  const { data: tokenRow } = await supabase.from('guest_tokens')
    .select('customer_id, table_booking_id, expires_at, consumed_at')
    .eq('hashed_token', tokenHash)
    .in('action_type', allowedActionTypes as unknown as string[])
    .maybeSingle()

  if (!tokenRow || !tokenRow.table_booking_id || !tokenRow.customer_id) {
    return { ok: false, reason: 'invalid_token' }
  }

  if (tokenRow.consumed_at) {
    return { ok: false, reason: 'invalid_token' }
  }

  const expiresAtMs = Date.parse(tokenRow.expires_at || '')
  if (!Number.isFinite(expiresAtMs)) {
    return { ok: false, reason: 'invalid_token' }
  }
  if (expiresAtMs <= Date.now()) {
    return { ok: false, reason: 'expired_token' }
  }

  return {
    ok: true,
    customer_id: tokenRow.customer_id,
    table_booking_id: tokenRow.table_booking_id
  }
}

type CandidateRow = {
  table_ids: string[] | null
  rank: number | null
  reason_code: string | null
}

function sameTableSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const rightSet = new Set(right)
  return left.every((id) => rightSet.has(id))
}

/**
 * Finds the party a table, or a set of joined tables, when a guest makes their booking bigger
 * than the tables it holds (BK-040, customer bookings review of 24 October 2026).
 *
 * This used to look for one free table big enough, smallest first. No table seats more than six,
 * so a party growing to seven or more was always refused with a generic error, and the search
 * ignored step-free and high-chair needs, maintenance holds, private hire and table priority, then
 * wrote the guest's window over the table's, dropping the turnaround. It now asks the one table
 * picker the booking engine uses (find_table_allocation_candidates, online channel, this booking
 * excluded) with the booking's own needs, over the window the table is really held for, and moves
 * through the same atomic function the staff screens use, keeping the turnaround.
 */
async function findTablesForGuestPartyIncrease(
  supabase: SupabaseClient<any, 'public', any>,
  input: {
    bookingId: string
    startIso: string
    bookingEndIso: string
    newPartySize: number
    currentTableIds: string[]
    bookingPurpose: string | null
    highChairCount: number
    requiresAccessibleTable: boolean
  }
): Promise<{ ok: true; movedToTableIds: string[] | null; tableEndIso: string } | { ok: false; reason: 'no_table' }> {
  const { data: assignmentRows, error: assignmentError } = await supabase.from('booking_table_assignments')
    .select('table_id, end_datetime')
    .eq('table_booking_id', input.bookingId)
  if (assignmentError) {
    throw new Error(`Could not read the booking's tables: ${assignmentError.message}`)
  }

  const carried = carriedTurnaroundMs(
    input.bookingEndIso,
    (assignmentRows ?? []).map((row) => (typeof row?.end_datetime === 'string' ? row.end_datetime : null))
  )
  const turnaroundMs = carried ?? (await readConfiguredTurnaroundMinutes(supabase)) * 60 * 1000
  const tableEndIso = new Date(Date.parse(input.bookingEndIso) + turnaroundMs).toISOString()

  const { data: candidates, error: candidateError } = await supabase.rpc('find_table_allocation_candidates', {
    p_start_at: input.startIso,
    p_end_at: tableEndIso,
    p_party_size: input.newPartySize,
    p_purpose: input.bookingPurpose === 'drinks' ? 'drinks' : 'food',
    p_high_chair_count: Math.max(0, input.highChairCount),
    p_requires_accessible_table: input.requiresAccessibleTable,
    p_preferred_table_ids: input.currentTableIds.length > 0 ? input.currentTableIds : null,
    p_channel: 'online',
    p_exclude_booking: input.bookingId,
  })
  if (candidateError) {
    throw new Error(`Could not look for a table: ${candidateError.message}`)
  }

  const ranked = ((candidates ?? []) as CandidateRow[])
    .filter((row) => typeof row.rank === 'number' && !row.reason_code && Array.isArray(row.table_ids) && row.table_ids.length > 0)
    .sort((left, right) => Number(left.rank) - Number(right.rank))

  // A few tries, because another booking can take the best option between the search and the
  // write. The assignment trigger is what refuses a clash; the picker only proposes.
  for (const candidate of ranked.slice(0, 5)) {
    const tableIds = candidate.table_ids as string[]
    if (sameTableSet(tableIds, input.currentTableIds)) {
      return { ok: true, movedToTableIds: null, tableEndIso }
    }
    const moved = await moveBookingAssignmentToTables(supabase, {
      bookingId: input.bookingId,
      targetTableIds: tableIds,
      startIso: input.startIso,
      endIso: tableEndIso,
      nowIso: new Date().toISOString(),
    })
    if (moved.ok) {
      return { ok: true, movedToTableIds: tableIds, tableEndIso }
    }
    if (moved.status !== 409) {
      throw new Error(moved.error)
    }
  }

  return { ok: false, reason: 'no_table' }
}

/** The tables a bigger party was moved off, and the window it was moved over. */
type GuestTableMove = { previousTableIds: string[]; startIso: string; endIso: string }

/**
 * Put a booking back on the tables it had before `findTablesForGuestPartyIncrease` moved it, when
 * the party size then failed to save (BK-053). A booking that had no table loses the rows the move
 * added. The move kept the turnaround the booking carried, so the same window puts it back as it
 * was. Never throws: the caller reports the original failure, and a failed undo is logged as an
 * error so it is seen in production.
 */
async function undoTableMoveForPartySize(
  supabase: SupabaseClient<any, 'public', any>,
  bookingId: string,
  move: GuestTableMove
): Promise<void> {
  try {
    if (move.previousTableIds.length === 0) {
      const { error } = await supabase.from('booking_table_assignments')
        .delete()
        .eq('table_booking_id', bookingId)
      if (error) throw error
      return
    }
    const restored = await moveBookingAssignmentToTables(supabase, {
      bookingId,
      targetTableIds: move.previousTableIds,
      startIso: move.startIso,
      endIso: move.endIso,
      nowIso: new Date().toISOString(),
    })
    if (!restored.ok) throw new Error(restored.error)
  } catch (error) {
    logger.error('Could not undo a table move after a guest party-size change failed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId, previousTableIds: move.previousTableIds }
    })
  }
}

export async function createTableManageToken(
  supabase: SupabaseClient<any, 'public', any>,
  input: {
    customerId: string
    tableBookingId: string
    bookingStartIso?: string | null
    appBaseUrl?: string
  }
): Promise<{ rawToken: string; url: string; expiresAt: string }> {
  const expiresAt = computeManageTokenExpiry(input.bookingStartIso)
  const token = await createGuestToken(supabase, {
    customerId: input.customerId,
    actionType: 'manage',
    tableBookingId: input.tableBookingId,
    expiresAt
  })

  const baseUrl = resolveGuestBaseUrl()
  return {
    rawToken: token.rawToken,
    url: `${baseUrl}/g/${token.rawToken}/table-manage`,
    expiresAt
  }
}

/**
 * The token behind the "are you still coming?" text.
 *
 * Deliberately its own action type rather than reusing 'manage'. A manage token is a
 * general key to the booking that the guest may have been given days earlier for another
 * reason; this one exists to answer one question at one moment, and keeping them separate
 * means the confirm page cannot be reached by an old link and a manage link cannot be
 * mistaken for an answer.
 *
 * Expiry follows the manage-token rule, so the link dies with the sitting rather than
 * lingering as a working key to a booking that has already happened.
 */
export async function createBookingConfirmToken(
  supabase: SupabaseClient<any, 'public', any>,
  input: {
    customerId: string
    tableBookingId: string
    bookingStartIso?: string | null
    appBaseUrl?: string
  }
): Promise<{ rawToken: string; url: string; expiresAt: string }> {
  const expiresAt = computeManageTokenExpiry(input.bookingStartIso)
  const token = await createGuestToken(supabase, {
    customerId: input.customerId,
    actionType: 'booking_confirm',
    tableBookingId: input.tableBookingId,
    expiresAt
  })

  const baseUrl = resolveGuestBaseUrl()
  return {
    rawToken: token.rawToken,
    url: `${baseUrl}/g/${token.rawToken}/confirm-booking`,
    expiresAt
  }
}

export async function getTableManagePreviewByRawToken(
  supabase: SupabaseClient<any, 'public', any>,
  rawToken: string,
  allowedActionTypes: readonly ManageTokenActionType[] = ['manage']
): Promise<TableManagePreviewResult> {
  const tokenRow = await getTableManageTokenRow(supabase, rawToken, allowedActionTypes)
  if (!tokenRow.ok) {
    return { state: 'blocked', reason: tokenRow.reason }
  }

  const { data: booking } = await supabase.from('table_bookings')
    .select(
      'id, customer_id, booking_reference, status, party_size, committed_party_size, special_requirements, booking_type, booking_purpose, start_datetime, end_datetime, is_outside_seating, event_booking_id'
    )
    .eq('id', tokenRow.table_booking_id)
    .maybeSingle()

  if (!booking) {
    return { state: 'blocked', reason: 'booking_not_found' }
  }

  if (booking.customer_id !== tokenRow.customer_id) {
    return { state: 'blocked', reason: 'token_customer_mismatch' }
  }

  if (!booking.start_datetime) {
    return { state: 'blocked', reason: 'booking_time_missing' }
  }

  const startAt = parseIsoDate(booking.start_datetime)
  if (!startAt) {
    return { state: 'blocked', reason: 'booking_time_missing' }
  }

  const now = new Date()
  // BK-074: the table half of an event booking is changed from the event, never from this link.
  const eventLinked = Boolean(booking.event_booking_id)
  const canEdit = booking.status === 'confirmed' && now.getTime() < startAt.getTime() && !eventLinked
  // A booking still waiting for its deposit can be cancelled too (review of 19 December 2026): the
  // guest who no longer wants it used to have to ring, or leave the table held until the hold ran
  // out. Nothing has been paid, so nothing is refunded; changing it still waits for the payment.
  const canCancel =
    (booking.status === 'confirmed' || booking.status === 'pending_payment') &&
    now.getTime() < startAt.getTime() &&
    !eventLinked

  const assignment = await findTableAssignment(supabase, booking.id)

  return {
    state: 'ready',
    table_booking_id: booking.id,
    customer_id: booking.customer_id,
    booking_reference: booking.booking_reference,
    status: booking.status,
    party_size: booking.party_size,
    committed_party_size: booking.committed_party_size,
    special_requirements: booking.special_requirements,
    booking_type: booking.booking_type,
    booking_purpose: booking.booking_purpose,
    start_datetime: booking.start_datetime,
    end_datetime: booking.end_datetime,
    table_id: assignment?.table_id || null,
    table_ids: assignment?.table_ids || [],
    table_name: assignment?.table_name || null,
    table_capacity: assignment?.table_capacity || null,
    is_outside_seating: booking.is_outside_seating === true,
    can_cancel: canCancel,
    can_edit: canEdit,
    event_linked: eventLinked
  }
}

/**
 * The refund terms the guest cancel page shows before the guest confirms.
 *
 * Read here rather than added to the preview: that preview is serialised straight to the page and
 * must not start carrying the venue's payment state. The two facts this needs are terms, not
 * money: the booking type and the cutoff the booking was sold on.
 *
 * A read that fails says nothing about days. Guessing bands for a seasonal booking is how a guest
 * is told their Christmas deposit is half refundable when it is all or nothing.
 */
export async function getGuestCancellationRefundNotice(
  supabase: SupabaseClient<any, 'public', any>,
  tableBookingId: string
): Promise<string> {
  const { data, error } = await supabase.from('table_bookings')
    .select('booking_type, deposit_refund_cutoff_days, status, paypal_deposit_capture_id')
    .eq('id', tableBookingId)
    .maybeSingle()

  if (error || !data) {
    if (error) {
      logger.warn('Could not read the cancellation refund terms for the guest manage page', {
        metadata: { tableBookingId, error: error.message }
      })
    }
    return 'If you paid a deposit, call us and we will sort it out with you.'
  }

  if (data.status === 'pending_payment' && !data.paypal_deposit_capture_id) {
    return 'Your deposit has not been paid, so there is nothing to refund. Cancelling releases your table.'
  }

  const cutoff = Number(data.deposit_refund_cutoff_days)
  return guestCancellationRefundNotice({
    isChristmas: isChristmasBookingType(data.booking_type ?? null),
    refundCutoffDays: Number.isFinite(cutoff) ? cutoff : null
  })
}

export async function updateTableBookingByRawToken(
  supabase: SupabaseClient<any, 'public', any>,
  input: {
    rawToken: string
    action: 'cancel' | 'update'
    newPartySize?: number | null
    notes?: string | null
    cancellationReason?: string | null
    cancellationReasonDetail?: string | null
    appBaseUrl?: string
    /** See ManageTokenActionType. Defaults to manage-only, as every existing caller expects. */
    allowedActionTypes?: readonly ManageTokenActionType[]
  }
): Promise<TableManageUpdateResult> {
  const preview = await getTableManagePreviewByRawToken(
    supabase,
    input.rawToken,
    input.allowedActionTypes ?? ['manage']
  )
  if (preview.state !== 'ready' || !preview.table_booking_id || !preview.customer_id) {
    return {
      state: 'blocked',
      reason: preview.reason || 'invalid_token'
    }
  }

  if (!preview.start_datetime) {
    return {
      state: 'blocked',
      reason: 'booking_time_missing'
    }
  }

  const startAt = parseIsoDate(preview.start_datetime)
  if (!startAt) {
    return {
      state: 'blocked',
      reason: 'booking_time_missing'
    }
  }

  const now = new Date()
  if (now.getTime() >= startAt.getTime()) {
    return {
      state: 'blocked',
      reason: 'booking_started'
    }
  }

  // A booking waiting for its deposit may be cancelled, never changed: a change is priced and
  // checked against the deposit that has not been paid yet.
  const awaitingDeposit = preview.status === 'pending_payment'
  if (preview.status !== 'confirmed' && !(awaitingDeposit && input.action === 'cancel')) {
    return {
      state: 'blocked',
      reason: 'booking_not_confirmed'
    }
  }

  const bookingId = preview.table_booking_id
  const customerId = preview.customer_id
  const oldPartySize = Math.max(1, Number(preview.party_size || 1))

  // The table half of an event booking is changed from the event, with its ticket (BK-074).
  // Cancelling or resizing it here would leave a paid ticket live with no seat.
  if (preview.event_linked) {
    return {
      state: 'blocked',
      reason: 'event_linked'
    }
  }

  // committed_party_size should always be set (NOT NULL in the DB since the v05 migration).
  // If it arrives as null/undefined here the TypeScript type is telling us something unexpected
  // happened (e.g. a direct DB insert that bypassed the RPC). We fall back to oldPartySize to
  // preserve existing behaviour, but we log a warning so the assumption is visible in the audit
  // trail rather than silently affecting the party-size commit rules.
  const committedPartySizeWasNull = preview.committed_party_size == null
  if (committedPartySizeWasNull) {
    logger.warn('[manage-booking] committed_party_size is null, falling back to party_size', {
      metadata: { bookingId }
    })
  }
  const oldCommittedSize = Math.max(1, Number(preview.committed_party_size ?? oldPartySize))

  const cleanNotes = input.notes ? input.notes.trim().slice(0, 500) : null

  if (input.action === 'cancel') {
    const nowIso = new Date().toISOString()

    let cancelQuery = supabase.from('table_bookings')
      .update({
        // An unpaid hold ends now. paypal_deposit_order_id is deliberately KEPT, as on every other
        // cancel path: it is the only pointer to the PayPal order, so a guest who paid at the same
        // moment is found by the reconciliation sweep, which records the capture and refunds a
        // cancelled booking in full (BK-047). An order nobody approves simply lapses at PayPal.
        ...(awaitingDeposit ? { hold_expires_at: null } : {}),
        status: 'cancelled',
        cancelled_at: nowIso,
        cancelled_by: 'guest',
        // Optional. Null when the guest did not say, which is a legitimate outcome rather
        // than missing data: they are never made to answer in order to cancel.
        cancellation_reason: formatCancellationReason(
          input.cancellationReason,
          input.cancellationReasonDetail
        ),
        updated_at: nowIso,
        special_requirements: cleanNotes ?? preview.special_requirements ?? null
      })
      .eq('id', bookingId)
      .eq('status', awaitingDeposit ? 'pending_payment' : 'confirmed')
    if (awaitingDeposit) {
      // A capture recorded since the page loaded makes this a paid booking, cancelled through the
      // confirmed path with its refund terms; the guest is asked to try again.
      cancelQuery = cancelQuery.is('paypal_deposit_capture_id', null)
    }
    const { data: cancelledBooking, error: cancelError } = await cancelQuery
      .select('id, booking_reference, booking_date')
      .maybeSingle()

    if (cancelError) {
      throw cancelError
    }

    if (!cancelledBooking) {
      return {
        state: 'blocked',
        reason: 'booking_not_confirmed'
      }
    }

    try {
      await recordAnalyticsEvent(supabase, {
        customerId,
        tableBookingId: bookingId,
        eventType: 'table_booking_cancelled',
        metadata: {
          cancelled_by: 'guest',
          ...(awaitingDeposit ? { deposit_unpaid: true } : {})
        }
      })
    } catch (analyticsError) {
      logger.warn('Failed to record guest table-booking cancellation analytics event', {
        metadata: {
          bookingId,
          customerId,
          error: analyticsError instanceof Error ? analyticsError.message : String(analyticsError)
        }
      })
    }

    // Refund the deposit and tell the guest, exactly as the three staff cancel routes do.
    //
    // This path used to set the status and stop there. Nothing refunded the deposit and nothing
    // told anybody, so a Christmas guest cancelling thirty days out lost a deposit that SSOT
    // section 7 says comes back in full, and the pub heard about it from the guest. No cron or
    // trigger covered it either: `refundAndNotifyOnCancel` was called from the staff routes alone.
    //
    // Never allowed to fail the cancellation. The booking is already cancelled by the time we get
    // here, and the helper writes its own audit row with `action_needed` when a refund throws, so
    // money still owed is queryable rather than invisible.
    try {
      // Imported here rather than at the top of the file: cancel-notify imports bookings, which
      // imports this module, so a module-scope import would close a cycle and leave one of the
      // three half-built depending on which was loaded first.
      const { refundAndNotifyOnCancel } = await import('./cancel-notify')
      await refundAndNotifyOnCancel(supabase, {
        bookingId,
        bookingReference: cancelledBooking.booking_reference || '',
        bookingDate: cancelledBooking.booking_date || '',
        customerId,
        source: 'guest_manage_link'
      })
    } catch (notifyError) {
      logger.error('Guest cancellation saved but the refund and notice path threw', {
        error: notifyError instanceof Error ? notifyError : new Error(String(notifyError)),
        metadata: { bookingId, customerId }
      })
    }

    // A guest cancellation is just a cancellation, however late it is.
    //
    // This used to raise a `late_cancel` charge request and email the manager for
    // approval. It was removed on 2026-08-06 because the charge could never be
    // taken: no card is held for any customer (there is no stored payment-method
    // column in the schema at all, and no customer has a `stripe_customer_id`).
    // In production it produced 21 approval emails worth GBP 1,020 and zero
    // successful charges. Telling a guest a fee "may apply" when we cannot
    // collect it, then asking a manager to rule on it, was cost with no benefit.
    //
    // Do not reinstate this without card capture landing first. As of
    // 2026-08-09 nothing raises a charge request at all: the FOH walkout button
    // now only records the incident, and the 27 requests still sitting pending
    // were waived. The runtime that served them (`charge-approvals.ts`, the
    // manager approval page at /m/<token>/charge-request, its Stripe
    // payment-intent webhook branch, and the reports panel) was then deleted,
    // because unreachable code that moves money reads as a working feature to
    // the next person and invites exactly the wrong kind of reinstatement.
    //
    // The `charge_requests` table and its 28 historical rows are deliberately
    // KEPT: they record real decisions about real guests, GBP 1,350 of fees
    // that were waived rather than charged. `guest_tokens.action_type` still
    // permits 'charge_approval' for the same reason, since 28 rows carry it.
    return {
      state: 'cancelled',
      table_booking_id: bookingId,
      customer_id: customerId,
      status: 'cancelled',
      charge_request_id: null,
      charge_amount: null
    }
  }

  const newPartySize = input.newPartySize != null ? Math.max(1, Math.trunc(input.newPartySize)) : oldPartySize

  // The website's own party limit, the setting the booking function reads for online bookings
  // (BK-129: this was a hard-coded 21, so lowering the setting never reached a guest's own change).
  // It stops a guest growing the party, never a booking that is already bigger: a Christmas dinner
  // books online for up to 26 and staff take up to 60 (owner decisions of 10 November 2026), and
  // such a guest must still be able to change their notes or cancel here.
  if (newPartySize > oldPartySize && newPartySize > (await readTableBookingPartyLimit(supabase))) {
    return {
      state: 'blocked',
      reason: 'too_large_party'
    }
  }

  // A Christmas party changes size through its own form (guest-christmas-party.ts), which knows who
  // is leaving and each new guest's courses. This box never did: the database refuses a size that
  // does not match the course list, and on a booking without one it skipped the 4-guest minimum
  // (BK-053). The page no longer shows the box on a Christmas booking, so this is a stale form.
  if (isChristmasBookingType(preview.booking_type ?? null) && newPartySize !== oldPartySize) {
    return {
      state: 'blocked',
      reason: 'christmas_party_form'
    }
  }

  const commitTime = getThreeDayCommitTime(startAt)
  let nextCommittedSize = oldCommittedSize
  if (now.getTime() < commitTime.getTime()) {
    nextCommittedSize = newPartySize
  }

  // Outside bookings hold no INDOOR table, so a party-size increase must never trigger table
  // allocation: we only update the party size. Skip the capacity/move check entirely for them
  // (they have no assignment rows and cannot be given one here). The outside table they DO hold
  // is re-costed for us, because the `party_size` UPDATE below trips the reconciling trigger
  // from 20260802000008_outside_reservation_sync.sql. Do not add a bespoke copy of that here.
  // The table move a bigger party needed, so it can be undone if the size then fails to save.
  let tableMove: GuestTableMove | null = null

  if (newPartySize > oldPartySize) {
    // What a bigger party has to be checked against. Read here rather than added to the preview,
    // which is serialised straight to the guest's page.
    const { data: needs, error: needsError } = await supabase.from('table_bookings')
      .select('booking_date, booking_time, booking_purpose, high_chair_count, requires_accessible_table')
      .eq('id', bookingId)
      .maybeSingle()
    if (needsError) {
      throw needsError
    }

    // The kitchen pacing limit holds for a guest's own increase as it does for a new booking
    // (BK-091). A check that cannot run refuses, so the kitchen is never overfilled on a guess.
    if (needs?.booking_date && needs.booking_time) {
      let overfills = true
      try {
        overfills = await guestIncreaseOverfillsKitchen(supabase, {
          bookingId,
          bookingDate: needs.booking_date,
          bookingTime: needs.booking_time,
          bookingPurpose: needs.booking_purpose ?? null,
          newPartySize,
          now,
        })
      } catch (pacingError) {
        logger.error('Guest party-size increase could not be checked against the kitchen limit', {
          error: pacingError instanceof Error ? pacingError : new Error(String(pacingError)),
          metadata: { bookingId, oldPartySize, newPartySize },
        })
      }
      if (overfills) {
        return {
          state: 'blocked',
          reason: 'slot_full'
        }
      }
    }

    const tableCapacity = Math.max(0, Number(preview.table_capacity || 0))

    if (preview.is_outside_seating !== true && newPartySize > tableCapacity) {
      if (!preview.start_datetime || !preview.end_datetime) {
        return {
          state: 'blocked',
          reason: 'no_table'
        }
      }

      const tables = await findTablesForGuestPartyIncrease(supabase, {
        bookingId,
        startIso: preview.start_datetime,
        bookingEndIso: preview.end_datetime,
        newPartySize,
        currentTableIds: preview.table_ids || [],
        bookingPurpose: needs?.booking_purpose ?? null,
        highChairCount: Math.max(0, Number(needs?.high_chair_count ?? 0)),
        requiresAccessibleTable: needs?.requires_accessible_table === true,
      })

      if (!tables.ok) {
        return {
          state: 'blocked',
          reason: tables.reason
        }
      }
      if (tables.movedToTableIds) {
        tableMove = {
          previousTableIds: preview.table_ids || [],
          startIso: preview.start_datetime,
          endIso: tables.tableEndIso,
        }
      }
    }
  }

  // Shrinking a party inside the three-day commit window used to raise a
  // `reduction_fee` charge request and email the manager. Removed on 2026-08-06
  // for the same reason as the late-cancel charge above: no card is held, so the
  // fee could never be collected. See the note in the cancel branch.

  let updatedBooking: { id: string } | null = null
  try {
    const { data, error: updateError } = await supabase.from('table_bookings')
      .update({
        party_size: newPartySize,
        committed_party_size: nextCommittedSize,
        special_requirements: cleanNotes ?? preview.special_requirements ?? null,
        updated_at: new Date().toISOString()
      })
      .eq('id', bookingId)
      .eq('status', 'confirmed')
      .select('id')
      .maybeSingle()

    if (updateError) {
      throw updateError
    }
    updatedBooking = data
  } catch (updateError) {
    // The move to a bigger table has already been saved, so put the booking back where it was
    // rather than leave it holding a table for a party size that never changed (BK-053).
    if (tableMove) await undoTableMoveForPartySize(supabase, bookingId, tableMove)
    throw updateError
  }

  if (!updatedBooking) {
    if (tableMove) await undoTableMoveForPartySize(supabase, bookingId, tableMove)
    return {
      state: 'blocked',
      reason: 'booking_not_confirmed'
    }
  }

  // A smaller party moves to a smaller table and a shorter sitting (a party of 7 cut to 5 here sat
  // holding two tables of six on 22 November 2026); a bigger one gets the longer sitting when its
  // tables are free for it. After the size is saved, and never able to fail the change. Imported
  // here like the alerts below, to keep the audit module out of everything that imports this file
  // for its token helpers.
  if (newPartySize !== oldPartySize) {
    const { rightSizeBookingAfterPartySizeChange } = await import('./party-size-right-size')
    await rightSizeBookingAfterPartySizeChange(supabase, {
      bookingId,
      oldPartySize,
      newPartySize,
      source: 'guest_manage_link',
    })
  }

  /*
   * The deposit follows the new size exactly as on the staff screens (owner decision D20): an
   * unpaid one is re-priced, a paid one is left and flagged to a manager, and a confirmed booking
   * that grows into owing one stays confirmed with the deposit owed and gets the payment link.
   *
   * A failure here must not fail the amendment: the size is already saved, and the transition
   * flags the cases a person has to decide.
   */
  let depositPaymentUrl: string | null = null
  // The party grew across the deposit line, so the booking is now a hold until the deposit is paid.
  let heldForDeposit = false
  let depositReview: string | null = null
  let bookingFacts: { booking_reference?: string | null; booking_date?: string | null } | null = null
  try {
    // Read the deposit state separately rather than widening the preview: that preview is
    // serialised straight to the guest-facing page, and it must not start carrying the
    // venue's internal payment state. Only the size columns changed above, so its status and
    // payment state are still the ones from before the change.
    const { data: depositState } = await supabase
      .from('table_bookings')
      .select(`booking_reference, ${PARTY_SIZE_DEPOSIT_COLUMNS}`)
      .eq('id', bookingId)
      .maybeSingle()

    if (depositState) {
      bookingFacts = depositState
      const transition = await applyPartySizeDepositTransition(supabase, {
        booking: {
          ...(depositState as PartySizeDepositTransitionBooking),
          // The row now carries the NEW size; the transition needs the old one as its base.
          party_size: oldPartySize,
        },
        previousPartySize: oldPartySize,
        newPartySize,
        sendSms: true,
        appBaseUrl: resolveGuestBaseUrl(),
      })
      if (transition.state === 'deposit_required') {
        depositPaymentUrl = transition.depositUrl
        heldForDeposit = transition.stillConfirmed === false
      }
      // A seasonal deposit is left for a person to check. That message used to be dropped here.
      if (transition.state === 'manual_review') depositReview = transition.message
    }
  } catch (depositError) {
    logger.error('Guest party-size amendment saved but the deposit transition failed', {
      error: depositError instanceof Error ? depositError : new Error(String(depositError)),
      metadata: { bookingId, oldPartySize, newPartySize },
    })
    depositReview = 'The deposit could not be checked automatically. Check it and handle it manually.'
  }

  // Every guest change is audited, and one that leaves the deposit for a person reaches the manager
  // (BK-053). Imported here for the same reason as cancel-notify above: it keeps the email and audit
  // modules out of everything that imports this file for its token helpers. Never throws.
  if (newPartySize !== oldPartySize) {
    const { recordGuestPartySizeChange } = await import('./party-size-alerts')
    await recordGuestPartySizeChange({
      tableBookingId: bookingId,
      bookingReference: bookingFacts?.booking_reference ?? preview.booking_reference ?? null,
      bookingDate: bookingFacts?.booking_date ?? null,
      previousPartySize: oldPartySize,
      newPartySize,
      depositReview,
    })
  }

  return {
    state: 'updated',
    table_booking_id: bookingId,
    customer_id: customerId,
    status: heldForDeposit ? 'pending_payment' : 'confirmed',
    old_party_size: oldPartySize,
    new_party_size: newPartySize,
    committed_party_size: nextCommittedSize,
    charge_request_id: null,
    charge_amount: null,
    deposit_payment_url: depositPaymentUrl
  }
}
