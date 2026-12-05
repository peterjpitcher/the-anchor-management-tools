import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { isBookingDateTbd } from '@/lib/private-bookings/tbd-detection'
import { getBookingConflictSummary } from './conflicts'
import {
  CONTRACT_NOT_SENT_MESSAGE,
  hireRoomProblems,
  loadOneHireReadiness,
  type HireReadinessFacts,
  type HireRoom,
} from './readiness'

/**
 * The one rule for "can this draft private hire be confirmed?" (owner decision, 5 December 2026).
 *
 * It used to live in three places that checked different things (a deposit being recorded, the
 * deposit being waived, staff changing the status) and was only asked when a deposit landed, so a
 * hire held back for a missing contract or a pending risk approval stayed a draft for ever. Now
 * `evaluateConfirmation` is the only place that decides, and `confirmIfReady` asks it again
 * whenever something that could clear a blocker changes.
 *
 * - `evaluateConfirmationFacts` is pure: facts in, answer out.
 * - `evaluateConfirmation` loads the facts once and never throws: a check that cannot run is the
 *   single `check_failed` blocker, so a booking is never confirmed on a read that did not happen.
 * - `confirmIfReady` confirms with one conditional update and sends the confirmation only if that
 *   update changed a row, so two triggers close together produce one confirmation. It never throws.
 */

/** Why a paid deposit left the booking a draft, when the confirmation checks themselves failed. */
export const GATE_CHECK_FAILED_REASON =
  'The checks before confirming could not run, so the booking was left as a draft. Check its rooms, guest count and contract, then confirm it by hand.'

export type ConfirmationBlockerCode =
  | 'space_conflict'
  | 'no_room'
  | 'no_guest_count'
  | 'over_capacity'
  | 'contract_not_sent'
  | 'contract_not_accepted'
  | 'risk_review'
  | 'gm_approval'
  | 'risk_rejected'
  | 'deposit_outstanding'
  | 'check_failed'

export interface ConfirmationBlocker {
  code: ConfirmationBlockerCode
  /** A plain sentence for staff. */
  message: string
}

/**
 * Where the question is asked from:
 * - payment: a deposit is being recorded. Paying after the contract was sent is acceptance.
 * - waiver: the deposit is being waived to nothing.
 * - manual: staff are changing the status. Owner decision D25: a sent contract is enough.
 * - recheck: something changed on a draft that already has its deposit settled. A deposit taken
 *   before the contract went out is not acceptance, so the customer must have signed.
 */
export type ConfirmationMode = 'payment' | 'waiver' | 'manual' | 'recheck'

export interface ConfirmationEvaluation {
  status: 'ready' | 'blocked'
  blockers: ConfirmationBlocker[]
  /** The deposit is paid or waived. */
  depositSettled: boolean
  /** What the booking looked like when it was judged; absent when the check could not run. */
  booking?: { status: string | null; eventDate: string | null; dateTbd: boolean }
}

export interface ConfirmationFactsInput {
  facts: HireReadinessFacts
  rooms: HireRoom[]
  /** Other holds on the same rooms, or null when the clash check is left to the caller. */
  conflicts: Array<{ space_name: string; customer_name: string | null; booking_status: string }> | null
  mode: ConfirmationMode
  /** A guest count or layout about to be saved with the status change. */
  pending?: { guestCount?: unknown; layout?: unknown }
}

const RISK_REVIEW_MESSAGE =
  'Risk review outstanding: high-risk booking has not been approved (outside food, high-power equipment or other §18 trigger)'
const GM_APPROVAL_MESSAGE = 'General Manager approval required before confirmation (SOP §6.7)'
const RISK_REJECTED_MESSAGE = 'The risk review for this booking was rejected, so it cannot be confirmed.'
export const CONTRACT_NOT_ACCEPTED_MESSAGE =
  'The deposit was taken before the contract went out, so the customer has not accepted the terms yet. It will confirm when they sign, or when you record their acceptance.'
const DEPOSIT_OUTSTANDING_MESSAGE = 'The deposit has not been paid or waived yet.'

function depositSettledOf(facts: Pick<HireReadinessFacts, 'depositPaidDate' | 'depositWaived'>): boolean {
  return Boolean(facts.depositPaidDate) || facts.depositWaived
}

function contractBlocker(facts: HireReadinessFacts, mode: ConfirmationMode): ConfirmationBlocker | null {
  if (facts.contractAcceptedAt) return null
  if (!facts.contractSentAt) return { code: 'contract_not_sent', message: CONTRACT_NOT_SENT_MESSAGE }
  if (mode === 'recheck' && facts.depositPaidDate && !facts.depositWaived) {
    const paid = Date.parse(facts.depositPaidDate)
    const sent = Date.parse(facts.contractSentAt)
    if (Number.isFinite(paid) && Number.isFinite(sent) && paid < sent) {
      return { code: 'contract_not_accepted', message: CONTRACT_NOT_ACCEPTED_MESSAGE }
    }
  }
  return null
}

/** The rule itself. Never reads the database. */
export function evaluateConfirmationFacts(input: ConfirmationFactsInput): ConfirmationEvaluation {
  const { facts, rooms, conflicts, mode, pending } = input
  const blockers: ConfirmationBlocker[] = []

  if (conflicts && conflicts.length > 0) {
    const first = conflicts[0]
    blockers.push({
      code: 'space_conflict',
      message: `Space conflict: ${first.space_name} is held by ${first.customer_name || 'another booking'} (${first.booking_status})`,
    })
  }

  for (const problem of hireRoomProblems(facts, rooms, pending)) {
    blockers.push({ code: problem.code as ConfirmationBlockerCode, message: problem.message })
  }

  const contract = contractBlocker(facts, mode)
  if (contract) blockers.push(contract)

  // 'low', 'normal', 'approved' and nothing recorded pass. Parties under 30 are marked as needing
  // a manager (deriveRiskStatus) and that stands (owner decision, 5 December 2026).
  if (facts.riskStatus === 'high') blockers.push({ code: 'risk_review', message: RISK_REVIEW_MESSAGE })
  else if (facts.riskStatus === 'gm_approval_required') blockers.push({ code: 'gm_approval', message: GM_APPROVAL_MESSAGE })
  else if (facts.riskStatus === 'rejected') blockers.push({ code: 'risk_rejected', message: RISK_REJECTED_MESSAGE })

  const depositSettled = depositSettledOf(facts)
  if (mode === 'recheck' && !depositSettled) {
    blockers.push({ code: 'deposit_outstanding', message: DEPOSIT_OUTSTANDING_MESSAGE })
  }

  return {
    status: blockers.length === 0 ? 'ready' : 'blocked',
    blockers,
    depositSettled,
    booking: {
      status: facts.status,
      eventDate: facts.eventDate ?? null,
      dateTbd: isBookingDateTbd({ date_tbd: facts.dateTbd ?? false, internal_notes: facts.internalNotes ?? null }),
    },
  }
}

// `any` because the session client, the admin client and the test fakes share no exported type
// (the same alias as readiness.ts and payments.ts).
type DbClient = ReturnType<typeof createAdminClient> | any

export interface EvaluateConfirmationOptions {
  mode?: ConfirmationMode
  pending?: { guestCount?: unknown; layout?: unknown }
  /**
   * Set false to leave the diary clash to the caller. Staff changing the status do: the booking
   * edit checks the diary against the dates being saved, not the ones stored.
   */
  checkSpaceConflicts?: boolean
}

/** Loads what the rule needs once, and judges it. Never throws. */
export async function evaluateConfirmation(
  bookingId: string,
  db?: DbClient,
  options: EvaluateConfirmationOptions = {},
): Promise<ConfirmationEvaluation> {
  const mode = options.mode ?? 'recheck'
  try {
    const conflicts = options.checkSpaceConflicts === false ? null : await getBookingConflictSummary(bookingId)
    const { facts, rooms } = await loadOneHireReadiness(bookingId, db)
    return evaluateConfirmationFacts({ facts, rooms, conflicts, mode, pending: options.pending })
  } catch (error) {
    logger.error('Confirmation check failed: the booking stays a draft', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId, mode },
    })
    return {
      status: 'blocked',
      blockers: [{ code: 'check_failed', message: GATE_CHECK_FAILED_REASON }],
      depositSettled: false,
    }
  }
}

export interface ConfirmIfReadyResult {
  confirmed: boolean
  blockers: ConfirmationBlocker[]
  /** Why nothing was confirmed, in a word or two, for logs and tests. */
  reason?: string
}

/**
 * Confirms a draft whose deposit is settled and whose blockers have all cleared. Called after
 * anything that could clear one: the contract sent or signed, a risk approved, a room added, a
 * capacity override, a guest count or date edit, and the daily check.
 *
 * Acts only on a draft with a settled deposit and a real, future event date. The change is one
 * conditional update (still a draft), and the confirmation goes out only if a row came back, so
 * two triggers a minute apart (the contract signature, then the food agreement) confirm once.
 * Never throws: a failure here must never fail the action or the signing hook that called it.
 */
export async function confirmIfReady(
  bookingId: string,
  cause: string,
  options: { performedByUserId?: string; db?: DbClient } = {},
): Promise<ConfirmIfReadyResult> {
  try {
    const db = options.db ?? createAdminClient()
    const evaluation = await evaluateConfirmation(bookingId, db, { mode: 'recheck' })
    const blockers = evaluation.blockers

    if (!evaluation.booking) return { confirmed: false, blockers, reason: 'check_failed' }
    if (evaluation.booking.status !== 'draft') return { confirmed: false, blockers: [], reason: 'not_a_draft' }
    if (evaluation.booking.dateTbd || !evaluation.booking.eventDate) {
      return { confirmed: false, blockers, reason: 'date_to_be_confirmed' }
    }
    if (evaluation.booking.eventDate.slice(0, 10) < getTodayIsoDate()) {
      return { confirmed: false, blockers, reason: 'event_in_past' }
    }
    if (!evaluation.depositSettled) return { confirmed: false, blockers, reason: 'deposit_not_settled' }
    if (blockers.length > 0) return { confirmed: false, blockers, reason: 'blocked' }

    const now = new Date().toISOString()
    const { data: rows, error } = await db
      .from('private_bookings')
      .update({ status: 'confirmed', cancellation_reason: null, hold_expiry: null, updated_at: now })
      .eq('id', bookingId)
      .eq('status', 'draft')
      // The deposit is judged again inside the update itself: a cash deposit deleted between the
      // check above and this write must not leave an unpaid booking confirmed.
      .or('deposit_paid_date.not.is.null,deposit_waived.eq.true')
      .select()
    if (error) {
      logger.error('Could not confirm a private booking that is ready', {
        error: new Error(error.message),
        metadata: { bookingId, cause },
      })
      return { confirmed: false, blockers: [], reason: 'update_failed' }
    }
    const confirmedRow = Array.isArray(rows) ? rows[0] : rows
    // Another trigger got there first: it sent the confirmation, so this one sends nothing.
    if (!confirmedRow) return { confirmed: false, blockers: [], reason: 'not_a_draft' }

    try {
      const { error: auditError } = await db.from('private_booking_audit').insert({
        booking_id: bookingId,
        action: 'auto_confirmed',
        field_name: 'status',
        old_value: 'draft',
        new_value: 'confirmed',
        performed_by: options.performedByUserId ?? null,
        // No acting user means the app did this itself (a signature, a payment, the daily check).
        // This table's convention for that is a null performed_by, as the signing hooks write, so
        // the metadata names the actor.
        metadata: options.performedByUserId ? { cause } : { cause, actor: 'system' },
      })
      if (auditError) throw new Error(auditError.message)
    } catch (auditFailure) {
      logger.error('Failed to audit an automatic confirmation (non-blocking)', {
        error: auditFailure instanceof Error ? auditFailure : new Error(String(auditFailure)),
        metadata: { bookingId, cause },
      })
    }

    try {
      // Loaded here, not at the top of the file: payments.ts asks this file for the rule.
      const { sendBookingConfirmedSideEffects } = await import('./payments')
      await sendBookingConfirmedSideEffects({
        db,
        booking: confirmedRow,
        performedByUserId: options.performedByUserId,
        analyticsVia: 'private_booking_auto_confirmed',
      })
    } catch (sideEffectFailure) {
      logger.error('The confirmation messages for an automatically confirmed booking failed', {
        error: sideEffectFailure instanceof Error ? sideEffectFailure : new Error(String(sideEffectFailure)),
        metadata: { bookingId, cause },
      })
    }

    try {
      revalidatePath('/private-bookings')
      revalidatePath(`/private-bookings/${bookingId}`)
    } catch {
      // Outside a request (a cron or a webhook) there may be nothing to revalidate.
    }

    return { confirmed: true, blockers: [] }
  } catch (error) {
    logger.error('Automatic confirmation check failed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId, cause },
    })
    return { confirmed: false, blockers: [], reason: 'error' }
  }
}
