import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { formatDateInLondon, shiftIsoDate, toLocalIsoDate } from '@/lib/dateUtils'
import { formatCurrency } from '@/lib/format'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { isBookingDateTbd } from '@/lib/private-bookings/tbd-detection'
import { isDepositAwaitingConfirmation } from '@/lib/private-bookings/deposit-confirmation'
import { contractOutOfDate, type ContractTermsItem } from '@/lib/private-bookings/contract-terms'
import { computeBookingMoney, type VatableBookingItem } from '@/lib/private-bookings/vat'
import { refundStillOwed } from '@/lib/private-bookings/refund-due'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'
import { getBookingConflictSummary } from './conflicts'
import {
  evaluateConfirmationFacts,
  type ConfirmationBlocker,
} from './confirmation'
import {
  hireRoomProblems,
  loadHireReadinessFacts,
  type HireReadinessFacts,
  type HireRoom,
} from './readiness'

/**
 * What a private booking needs next, in one answer (owner request, 5 December 2026: the page had
 * thirty blocks and no "what do I do next", and the list could not answer "what needs me today").
 *
 * - `nextStepFor` is pure: facts in, answer out, no database, no clock. The caller passes the
 *   London calendar day and every number it needs (balance, refund owed), so the same answer is
 *   given wherever it is asked and a test can fix the day.
 * - `loadListNextSteps` is the thin loader for the bookings list: one batched read of every live
 *   booking, plus the readiness facts the rule already reads.
 *
 * It does not decide whether a draft can be confirmed: `evaluateConfirmationFacts` does
 * (confirmation.ts), and the blockers it returns are the order of the steps here. The "needs
 * attention" definitions are attention.ts's: a paid draft that did not confirm, and rooms that are
 * missing or too small; this adds the contract, the risk review and the money.
 *
 * Client components may only `import type` from this file: it reaches the admin client.
 */

export type NextStepWaitingOn = 'staff' | 'manager' | 'customer' | 'nobody'

/** The button the booking page wires to a control it already has. */
export type NextStepActionKind =
  | 'process_refund'
  | 'add_room'
  | 'set_guest_count'
  | 'confirm_deposit'
  | 'record_deposit_payment'
  | 'send_contract'
  | 'record_acceptance'
  | 'approve_risk'
  | 'try_again'
  | 'confirm_booking'
  | 'record_balance_payment'
  | 'close_out'

export interface NextStep {
  key: string
  headline: string
  detail: string | null
  waitingOn: NextStepWaitingOn
  action: { kind: NextStepActionKind; label: string } | null
  blockers: ConfirmationBlocker[]
}

/** A clash with another hold on the same rooms, as the diary check returns it. */
export interface NextStepConflict {
  space_name: string
  customer_name: string | null
  booking_status: string
}

export interface NextStepInput {
  /** The London calendar day, YYYY-MM-DD. */
  todayIso: string
  /** Status, deposit, contract, risk, rooms, guest count and date, as the confirmation rule reads them. */
  facts: HireReadinessFacts
  /** Every venue room, for the "add the next room" advice inside the room checks. */
  rooms: HireRoom[]
  /** Other holds on the same rooms, or null when the clash check was not run (the list). */
  conflicts: NextStepConflict[] | null
  /** The checks could not be read: the booking is never reported ready on a read that did not happen. */
  checkFailed?: boolean
  /** The hold on a draft, as an instant. */
  holdExpiry: string | null
  /** The deposit on the booking. */
  depositAmount: number
  /** The contract the customer holds no longer matches the booking (contractOutOfDate). */
  contractOutOfDate: boolean
  /** What the customer still owes for the hire, VAT included; null when it is on an invoice or not known. */
  balanceOutstanding: number | null
  balanceDueDate: string | null
  /** What a cancellation promised to refund and has not yet (refundStillOwed). */
  refundOwed: number
  refundDueBy: string | null
}

const DAY_FORMAT: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long' }

function day(value: string): string {
  return formatDateInLondon(value, DAY_FORMAT)
}

function isoDay(value: string | null | undefined): string | null {
  return value ? String(value).slice(0, 10) : null
}

function step(
  key: string,
  headline: string,
  detail: string | null,
  waitingOn: NextStepWaitingOn,
  action: NextStep['action'],
  blockers: ConfirmationBlocker[] = [],
): NextStep {
  return { key, headline, detail, waitingOn, action, blockers }
}

const NOTHING_CANCELLED = step('cancelled', 'Nothing to do', 'This booking is cancelled.', 'nobody', null)
const NOTHING_COMPLETED = step('completed', 'Nothing to do', 'This booking is completed.', 'nobody', null)

/** One line about the hold: when it runs out, or that it already has. */
function holdSentence(holdExpiry: string | null, todayIso: string): string {
  if (!holdExpiry) return 'No hold date is set.'
  const heldUntil = toLocalIsoDate(new Date(holdExpiry))
  if (heldUntil < todayIso) return `The hold ran out on ${day(holdExpiry)}.`
  if (heldUntil === todayIso) return 'The hold runs out today.'
  return `The hold runs until ${day(holdExpiry)}.`
}

function stepForBlocker(blocker: ConfirmationBlocker, all: ConfirmationBlocker[]): NextStep {
  switch (blocker.code) {
    case 'contract_not_sent':
      return step(
        'send_contract',
        'Send the contract',
        'The customer needs the contract before this booking can be confirmed.',
        'staff',
        { kind: 'send_contract', label: 'Email Contract' },
        all,
      )
    case 'contract_not_accepted':
      return step(
        'awaiting_signature',
        'Waiting for the customer to sign',
        'The deposit came in before the contract went out, so the booking confirms when they sign.',
        'customer',
        { kind: 'record_acceptance', label: 'Record Acceptance Another Way' },
        all,
      )
    case 'risk_review':
    case 'gm_approval':
      return step(
        'approve_risk',
        'Approve the risk',
        'A manager has to approve the risk review before this booking can be confirmed.',
        'manager',
        { kind: 'approve_risk', label: 'Approve the Risk' },
        all,
      )
    case 'risk_rejected':
      return step(
        'risk_rejected',
        'The risk review was rejected',
        'A manager rejected it, so this booking cannot be confirmed.',
        'manager',
        null,
        all,
      )
    case 'space_conflict':
      return step('space_conflict', 'Another booking holds the room', blocker.message, 'staff', null, all)
    case 'over_capacity':
      return step(
        'over_capacity',
        'More guests than the room holds',
        'Add another room, lower the guest count, or ask a manager to allow it.',
        'staff',
        null,
        all,
      )
    case 'no_room':
      return step('add_room', 'Add the room', 'Book a room for this hire so the rest of the pub is not sold over it.', 'staff', { kind: 'add_room', label: 'Add Room' }, all)
    case 'no_guest_count':
      return step(
        'add_guest_count',
        'Add the guest count',
        'Nobody can check the room is big enough without it.',
        'staff',
        { kind: 'set_guest_count', label: 'Add Guest Count' },
        all,
      )
    case 'check_failed':
      return step(
        'check_failed',
        'The checks could not run',
        'Try again. If it keeps failing, check the rooms, guest count and contract by hand.',
        'staff',
        { kind: 'try_again', label: 'Try Again' },
        all,
      )
    case 'deposit_outstanding':
    default:
      return step('awaiting_deposit', 'Waiting for the deposit', blocker.message, 'customer', null, all)
  }
}

function draftStep(input: NextStepInput): NextStep {
  const { facts, rooms, todayIso } = input
  const eventDay = isoDay(facts.eventDate)
  const dateTbd = isBookingDateTbd({ date_tbd: facts.dateTbd ?? false, internal_notes: facts.internalNotes ?? null })

  // A draft whose date has gone can no longer be confirmed (confirmIfReady refuses it). Nobody is
  // waiting on anything, so it is not counted as needing attention: dozens of old enquiries would
  // bury the bookings that do.
  if (!dateTbd && eventDay && eventDay < todayIso) {
    return step(
      'draft_past',
      'The event date has passed',
      'This booking is still a draft. Cancel it, or change the date if it has moved.',
      'nobody',
      null,
    )
  }

  // 1. The room and the guest count, before anything is asked of the customer.
  const roomProblems = hireRoomProblems(facts, rooms)
  const noRoom = roomProblems.some((problem) => problem.code === 'no_room')
  const noGuests = roomProblems.some((problem) => problem.code === 'no_guest_count')
  if (noRoom || noGuests) {
    const both = noRoom && noGuests
    return step(
      both ? 'add_room_and_guests' : noRoom ? 'add_room' : 'add_guest_count',
      both ? 'Add the room and the guest count' : noRoom ? 'Add the room' : 'Add the guest count',
      both
        ? 'Without them the rest of the pub is not held, and nobody can check the room is big enough.'
        : noRoom
          ? 'Book a room for this hire so the rest of the pub is not sold over it.'
          : 'Nobody can check the room is big enough without it.',
      'staff',
      noRoom ? { kind: 'add_room', label: 'Add Room' } : { kind: 'set_guest_count', label: 'Add Guest Count' },
      roomProblems.map((problem) => ({ code: problem.code, message: problem.message })),
    )
  }

  // 2. A deposit the customer has not been told about yet.
  const awaiting = isDepositAwaitingConfirmation({
    status: facts.status,
    deposit_amount: input.depositAmount,
    deposit_paid_date: facts.depositPaidDate,
    deposit_waived: facts.depositWaived,
    deposit_confirmed_at: facts.depositConfirmedAt,
  })
  if (awaiting) {
    return step(
      'confirm_deposit',
      'Confirm the deposit and send the contract',
      `The customer has not been told about the ${formatCurrency(input.depositAmount)} deposit yet.`,
      'staff',
      { kind: 'confirm_deposit', label: 'Confirm Deposit' },
    )
  }

  // 3. A deposit asked for and not paid: the customer's move.
  const depositRequired = input.depositAmount > 0 && !facts.depositWaived
  const depositSettled = Boolean(facts.depositPaidDate) || facts.depositWaived
  if (depositRequired && !depositSettled) {
    return step(
      'awaiting_deposit',
      'Waiting for the customer to pay the deposit',
      `${formatCurrency(input.depositAmount)} deposit requested. ${holdSentence(input.holdExpiry, todayIso)}`,
      'customer',
      { kind: 'record_deposit_payment', label: 'Record Payment' },
    )
  }

  // 4. Settled (or no deposit asked for): whatever still blocks the confirmation, in the rule's order.
  // A draft with no deposit is judged as staff confirming by hand (a sent contract is enough);
  // one with a paid deposit is judged as the rule judges it when something changes.
  const evaluation = evaluateConfirmationFacts({
    facts,
    rooms,
    conflicts: input.conflicts,
    mode: depositSettled ? 'recheck' : 'manual',
  })
  const blockers: ConfirmationBlocker[] = [
    ...(input.checkFailed ? [{ code: 'check_failed' as const, message: 'The checks before confirming could not run.' }] : []),
    ...evaluation.blockers.filter((blocker) => blocker.code !== 'deposit_outstanding'),
  ]
  if (blockers.length > 0) return stepForBlocker(blockers[0], blockers)

  // 5. Nothing blocks it.
  if (dateTbd) {
    return step(
      'date_tbd',
      'Waiting for the event date',
      'It stays a draft until the customer confirms the date.',
      'customer',
      null,
    )
  }
  return step(
    'confirm_booking',
    'Confirm the booking',
    'Everything is in place. It should have confirmed itself, so confirm it by hand.',
    'staff',
    { kind: 'confirm_booking', label: 'Confirm Booking' },
  )
}

function confirmedStep(input: NextStepInput): NextStep {
  const { facts, todayIso } = input
  const eventDay = isoDay(facts.eventDate)
  const dateTbd = isBookingDateTbd({ date_tbd: facts.dateTbd ?? false, internal_notes: facts.internalNotes ?? null })

  if (input.contractOutOfDate) {
    return step(
      'send_updated_contract',
      'Send the updated contract',
      'The booking has changed since the customer was sent the contract.',
      'staff',
      { kind: 'send_contract', label: 'Email Contract' },
    )
  }

  if (dateTbd || !eventDay) {
    return step('date_tbd', 'Waiting for the event date', 'Nothing more can be done until the customer confirms it.', 'customer', null)
  }

  const eventPassed = eventDay < todayIso

  // An upcoming hire still needs its room and guest count, however it got confirmed (the list's
  // hire_attention badges flag the same three). hireRoomProblems respects a manager's capacity
  // override, as attention.ts does. A past hire goes straight to the money and the close-out.
  if (!eventPassed) {
    const roomProblems = hireRoomProblems(facts, input.rooms)
    const blockers = roomProblems.map((problem) => ({ code: problem.code, message: problem.message }))
    const noRoom = roomProblems.some((problem) => problem.code === 'no_room')
    const noGuests = roomProblems.some((problem) => problem.code === 'no_guest_count')
    if (noRoom || noGuests) {
      const both = noRoom && noGuests
      return step(
        both ? 'add_room_and_guests' : noRoom ? 'add_room' : 'add_guest_count',
        both ? 'Add the room and the guest count' : noRoom ? 'Add the room' : 'Add the guest count',
        both
          ? 'This booking is confirmed but has no room or guest count, so the rest of the pub is not held and nobody can check the room is big enough.'
          : noRoom
            ? 'This booking is confirmed but has no room, so the rest of the pub is not held for it.'
            : 'This booking is confirmed but has no guest count, so nobody can check the room is big enough.',
        'staff',
        noRoom ? { kind: 'add_room', label: 'Add Room' } : { kind: 'set_guest_count', label: 'Add Guest Count' },
        blockers,
      )
    }
    if (roomProblems.some((problem) => problem.code === 'over_capacity')) {
      return step(
        'over_capacity',
        'More guests than the room holds',
        'This booking is confirmed with more guests than its rooms hold. Add another room, lower the guest count, or ask a manager to allow it.',
        'staff',
        null,
        blockers,
      )
    }
  }

  const balance = input.balanceOutstanding
  if (balance !== null && balance > 0.004) {
    const due = isoDay(input.balanceDueDate)
    if ((due !== null && due <= todayIso) || eventPassed) {
      return step(
        'record_balance',
        'Record the balance payment',
        due === null
          ? `${formatCurrency(balance)} is still owed.`
          : due === todayIso
            ? `${formatCurrency(balance)} balance is due today.`
            : due < todayIso
              ? `${formatCurrency(balance)} balance was due ${day(due)}.`
              : `${formatCurrency(balance)} is still owed.`,
        'staff',
        { kind: 'record_balance_payment', label: 'Record Payment' },
      )
    }
    return step(
      'awaiting_balance',
      'Waiting for the customer to pay the balance',
      due === null ? `${formatCurrency(balance)} is outstanding.` : `${formatCurrency(balance)} is due by ${day(due)}.`,
      'customer',
      null,
    )
  }

  if (eventPassed) {
    return step(
      'close_out',
      'Close out the booking',
      'The event has passed. Record how it was settled and close the booking.',
      'staff',
      { kind: 'close_out', label: 'Close Out' },
    )
  }

  return step('all_set', `All set for ${day(eventDay)}`, null, 'nobody', null)
}

/** What this booking needs next. Pure. */
export function nextStepFor(input: NextStepInput): NextStep {
  switch (input.facts.status) {
    case 'cancelled': {
      if (input.refundOwed > 0.004) {
        const owed = formatCurrency(input.refundOwed)
        const dueBy = isoDay(input.refundDueBy)
        return step(
          'refund_owed',
          'Process the refund',
          dueBy ? `${owed} is still owed to the customer, promised by ${day(dueBy)}.` : `${owed} is still owed to the customer.`,
          'staff',
          { kind: 'process_refund', label: 'Process Refund' },
        )
      }
      return NOTHING_CANCELLED
    }
    case 'completed':
      return NOTHING_COMPLETED
    case 'draft':
      return draftStep(input)
    case 'confirmed':
      return confirmedStep(input)
    default:
      return step('unknown', 'Nothing to do', null, 'nobody', null)
  }
}

/** True when a person at the venue has to act: staff or a manager, not the customer. */
export function needsAttention(next: Pick<NextStep, 'waitingOn'>): boolean {
  return next.waitingOn === 'staff' || next.waitingOn === 'manager'
}

/** Ids of the bookings that need a person, soonest event first. Total across every page. */
export function attentionIdsSoonestFirst(
  entries: ReadonlyArray<{ id: string; eventDate: string | null; next: Pick<NextStep, 'waitingOn'> }>,
): string[] {
  return entries
    .filter((entry) => needsAttention(entry.next))
    .sort((a, b) => (a.eventDate ?? '9999').localeCompare(b.eventDate ?? '9999') || a.id.localeCompare(b.id))
    .map((entry) => entry.id)
}

/**
 * What the customer still owes for a hire that is not invoiced: the VAT-inclusive total of the
 * items (less the booking discount) less the payments recorded. The detail page adds issued extras
 * and reads an invoice's own balance; the list cannot, so an invoiced booking is `null` there.
 */
export function balanceOutstandingFromItems(input: {
  items: ReadonlyArray<ContractTermsItem>
  discountType?: string | null
  discountAmount?: number | string | null
  paid: number
  /** Issued extras charged on top of the items. */
  extraCharges?: number
}): number {
  const money = computeBookingMoney(
    input.items.map((item): VatableBookingItem => ({
      quantity: Number(item.quantity ?? 0),
      unit_price: Number(item.unit_price ?? 0),
      line_total: item.line_total === null || item.line_total === undefined ? null : Number(item.line_total),
      vat_rate: item.vat_rate === null || item.vat_rate === undefined ? null : Number(item.vat_rate),
      discount_type: item.discount_type === 'percent' || item.discount_type === 'fixed' ? item.discount_type : null,
      discount_value: item.discount_value === null || item.discount_value === undefined ? null : Number(item.discount_value),
    })),
    input.discountType === 'percent' || input.discountType === 'fixed' ? input.discountType : null,
    input.discountAmount === null || input.discountAmount === undefined ? null : Number(input.discountAmount),
  )
  return Math.max(0, Math.round((money.grossTotal + (input.extraCharges ?? 0) - input.paid) * 100) / 100)
}

// ---------------------------------------------------------------------------
// The list: every live booking in one batched read
// ---------------------------------------------------------------------------

// `any` because the session client, the admin client and the test fakes share no exported type
// (the same alias as readiness.ts).
type DbClient = ReturnType<typeof createAdminClient> | any

/**
 * How far back a draft is still looked at. A confirmed booking has no limit: a hire that was never
 * closed out, or whose balance was never recorded, needs someone however long ago it was (four
 * from 2025 were missing from Needs Attention on the day it shipped). A draft with no date yet is
 * always looked at.
 */
export const LIST_LOOKBACK_DAYS = 365

/** `.in()` lists go in the URL, so a long one is split. */
const IDS_PER_READ = 100

interface CandidateRow {
  id: string
  status: string | null
  event_date: string | null
  start_time: string | null
  end_time: string | null
  end_time_next_day: boolean | null
  guest_count: number | string | null
  hold_expiry: string | null
  deposit_amount: number | string | null
  balance_due_date: string | null
  discount_type: string | null
  discount_amount: number | string | null
  invoice_id: string | null
  contract_terms: unknown
  contract_version: number | null
  contract_sent_at: string | null
  contract_accepted_at: string | null
  date_tbd: boolean | null
  internal_notes: string | null
  refund_due_amount: number | string | null
  refund_due_by: string | null
  items: ContractTermsItem[] | null
  payments: Array<{ amount: number | string | null }> | null
}

export interface ListNextSteps {
  steps: Map<string, NextStep>
  /** The readiness facts read for every live booking, so the list does not read them twice. */
  facts: Map<string, HireReadinessFacts>
  rooms: HireRoom[]
  /** Event date per live booking, for ordering. */
  eventDates: Map<string, string | null>
}

/**
 * The next step of every live booking: every confirmed one, and drafts from a year ago onwards
 * or with no date yet. One read of the bookings (with
 * their items and payments embedded) and the readiness facts the confirmation rule already reads;
 * both are batched over every booking, never per row. Space clashes need one diary call per
 * booking, so the list does not show them: the booking page does.
 *
 * Throws when a read fails: the caller decides whether the list can go on without it.
 */
export async function loadListNextSteps(
  input: { todayIso?: string; db?: DbClient } = {},
): Promise<ListNextSteps> {
  const db = input.db ?? createAdminClient()
  const todayIso = input.todayIso ?? toLocalIsoDate(new Date())
  const since = shiftIsoDate(todayIso, -LIST_LOOKBACK_DAYS) ?? todayIso

  const rows = await fetchAllRows<CandidateRow>(
    (from, to) =>
      db
        .from('private_bookings')
        .select(
          `id, status, event_date, start_time, end_time, end_time_next_day, guest_count, hold_expiry,
           deposit_amount, balance_due_date, discount_type, discount_amount, invoice_id, contract_terms,
           contract_version, contract_sent_at, contract_accepted_at, date_tbd, internal_notes,
           refund_due_amount, refund_due_by,
           items:private_booking_items(space_id, quantity, unit_price, line_total, vat_rate, discount_type, discount_value),
           payments:private_booking_payments(amount)`,
        )
        // Every confirmed booking, drafts from a year back or with no date, plus any cancelled
        // booking that still has a refund promised (attention.ts reads the same set); not every
        // cancelled booking ever.
        .or(
          `status.eq.confirmed,and(status.eq.draft,or(event_date.gte.${since},event_date.is.null)),and(status.eq.cancelled,refund_due_amount.gt.0)`,
        )
        .order('event_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    { label: 'live private bookings for the next step' },
  )
  const candidates = rows.filter((row) => {
    if (row.status === 'cancelled') return Number(row.refund_due_amount ?? 0) > 0
    if (row.status === 'confirmed') return true
    if (row.status === 'draft') return !row.event_date || String(row.event_date).slice(0, 10) >= since
    return false
  })

  // The completed refunds recorded against the cancelled ones: one read for all of them, the
  // same read and rule (refundStillOwed) that attention.ts uses for the to-do list.
  const refundedById = new Map<string, number>()
  const cancelledIds = candidates.filter((row) => row.status === 'cancelled').map((row) => row.id)
  for (let start = 0; start < cancelledIds.length; start += IDS_PER_READ) {
    const { data: refunds, error: refundsError } = await db
      .from('payment_refunds')
      .select('source_id, amount')
      .eq('source_type', 'private_booking')
      .eq('status', 'completed')
      .in('source_id', cancelledIds.slice(start, start + IDS_PER_READ))
    if (refundsError) throw new Error(`Could not read the refunds recorded: ${refundsError.message}`)
    for (const refund of (refunds ?? []) as Array<{ source_id: string; amount: number | string }>) {
      refundedById.set(refund.source_id, (refundedById.get(refund.source_id) ?? 0) + (Number(refund.amount) || 0))
    }
  }

  const facts = new Map<string, HireReadinessFacts>()
  let rooms: HireRoom[] | undefined
  const ids = candidates.map((row) => row.id)
  // One read for a normal day; a long list is split so no request line gets too long. An empty
  // list still reads the rooms once, as the facts loader does.
  const chunks: string[][] = []
  for (let start = 0; start < ids.length; start += IDS_PER_READ) chunks.push(ids.slice(start, start + IDS_PER_READ))
  if (chunks.length === 0) chunks.push([])
  for (const chunk of chunks) {
    const loaded = await loadHireReadinessFacts(chunk, { db, rooms })
    rooms = loaded.rooms
    for (const [id, one] of loaded.facts) facts.set(id, one)
  }

  const steps = new Map<string, NextStep>()
  const eventDates = new Map<string, string | null>()
  for (const row of candidates) {
    const one = facts.get(row.id)
    if (!one) continue
    eventDates.set(row.id, row.event_date ? String(row.event_date).slice(0, 10) : null)
    const items = row.items ?? []
    const paid = (row.payments ?? []).reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0)
    const stale = contractOutOfDate(
      {
        status: row.status,
        event_date: row.event_date,
        date_tbd: row.date_tbd,
        start_time: row.start_time,
        end_time: row.end_time,
        end_time_next_day: row.end_time_next_day,
        guest_count: row.guest_count,
        discount_type: row.discount_type,
        discount_amount: row.discount_amount,
        contract_version: row.contract_version,
        contract_sent_at: row.contract_sent_at,
        contract_accepted_at: row.contract_accepted_at,
        contract_terms: row.contract_terms,
      },
      items,
    )
    steps.set(
      row.id,
      nextStepFor({
        todayIso,
        facts: one,
        rooms: rooms ?? [],
        conflicts: null,
        holdExpiry: row.hold_expiry,
        depositAmount: Number(row.deposit_amount ?? 0) || 0,
        contractOutOfDate: stale !== null,
        balanceOutstanding: row.invoice_id
          ? null
          : balanceOutstandingFromItems({ items, discountType: row.discount_type, discountAmount: row.discount_amount, paid }),
        balanceDueDate: row.balance_due_date,
        refundOwed: row.status === 'cancelled' ? refundStillOwed(row, refundedById.get(row.id) ?? 0) : 0,
        refundDueBy: row.refund_due_by,
      }),
    )
  }

  if (steps.size !== candidates.length) {
    logger.warn('Some live private bookings had no readiness facts, so they have no next step', {
      metadata: { bookings: candidates.length, withNextStep: steps.size },
    })
  }

  return { steps, facts, rooms: rooms ?? [], eventDates }
}

// ---------------------------------------------------------------------------
// The booking page: one booking, from what the page has already loaded
// ---------------------------------------------------------------------------

/**
 * The next step of the booking on screen. The page has already read the booking, its payments and
 * the readiness facts, so only the diary check is read here (for a draft). The money is worked out
 * the way the page's own Balance Due and Close Out figures are, so the bar and the panels agree.
 * Never throws: a diary check that fails is reported as the booking's `check_failed` step.
 */
export async function loadNextStepForBooking(input: {
  booking: PrivateBookingWithDetails
  facts: HireReadinessFacts
  rooms: HireRoom[]
  /** Completed refunds recorded against the booking, in pounds. */
  refundedTotal: number
  todayIso?: string
}): Promise<NextStep> {
  const { booking, facts, rooms } = input
  const todayIso = input.todayIso ?? toLocalIsoDate(new Date())
  const dateTbd = isBookingDateTbd(booking)

  let conflicts: NextStepConflict[] | null = null
  let checkFailed = false
  if (booking.status === 'draft' && !dateTbd) {
    try {
      conflicts = await getBookingConflictSummary(booking.id)
    } catch (error) {
      checkFailed = true
      logger.error('The diary check for the Next step bar failed', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { bookingId: booking.id },
      })
    }
  }

  const items = (booking.items ?? []) as unknown as ContractTermsItem[]
  const stale = contractOutOfDate({ ...booking, date_tbd: dateTbd } as Parameters<typeof contractOutOfDate>[0], items)
  const supplementary = Number(booking.supplementary_charges_total ?? 0) || 0
  const paid =
    (booking.payments ?? []).reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0) +
    (Number(booking.applied_deposit_amount ?? 0) || 0)
  const balanceOutstanding =
    booking.invoice_id && booking.invoice_balance_total !== null && booking.invoice_balance_total !== undefined
      ? Number(booking.invoice_balance_total) || 0
      : balanceOutstandingFromItems({
          items,
          discountType: booking.discount_type,
          discountAmount: booking.discount_amount,
          paid,
          extraCharges: supplementary,
        })

  return nextStepFor({
    todayIso,
    facts,
    rooms,
    conflicts,
    checkFailed,
    holdExpiry: booking.hold_expiry ?? null,
    depositAmount: Number(booking.deposit_amount ?? 0) || 0,
    contractOutOfDate: stale !== null,
    balanceOutstanding,
    balanceDueDate: booking.balance_due_date ?? null,
    refundOwed: booking.status === 'cancelled' ? refundStillOwed(booking, input.refundedTotal) : 0,
    refundDueBy: booking.refund_due_by ?? null,
  })
}
