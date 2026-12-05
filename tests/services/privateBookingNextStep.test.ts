import { beforeEach, describe, expect, it, vi } from 'vitest'
import { formatDateInLondon, shiftIsoDate } from '@/lib/dateUtils'
import type { HireReadinessFacts, HireRoom } from '@/services/private-bookings/readiness'

/**
 * What a private booking needs next (next-step.ts). One test per state, and the order they win in.
 * Pure: the day is passed in, so the same answers come out in London and in UTC.
 */

// A plain function, not vi.fn: a vi.fn whose promise rejects is reported by vitest as a failure of
// the test even when the code under test catches it.
const state = vi.hoisted(() => ({
  calls: 0,
  next: (async () => []) as () => Promise<unknown[]>,
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/services/private-bookings/conflicts', async () => {
  const actual = await vi.importActual<typeof import('@/services/private-bookings/conflicts')>('@/services/private-bookings/conflicts')
  return { ...actual, getBookingConflictSummary: async () => { state.calls += 1; return state.next() } }
})

import {
  attentionIdsSoonestFirst,
  balanceOutstandingFromItems,
  loadNextStepForBooking,
  needsAttention,
  nextStepFor,
  type NextStepInput,
} from '@/services/private-bookings/next-step'

const TODAY = '2026-12-05'
const DINING: HireRoom = { id: 'dining', name: 'The Dining Room', capacity_seated: 26, capacity_standing: 50, blocks_all_spaces: false, active: true, display_order: 1 }
const BAR: HireRoom = { id: 'bar', name: 'The Bar', capacity_seated: 20, capacity_standing: 40, blocks_all_spaces: false, active: true, display_order: 2 }

const FUTURE = shiftIsoDate(TODAY, 40) as string
const PAST = shiftIsoDate(TODAY, -3) as string
const LONG_DAY: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long' }

function facts(overrides: Partial<HireReadinessFacts> = {}): HireReadinessFacts {
  return {
    bookingId: 'b1',
    status: 'draft',
    guestCount: 20,
    layout: null,
    rooms: [DINING],
    override: null,
    contractSentAt: '2026-11-20T10:00:00Z',
    contractAcceptedAt: null,
    depositPaidDate: '2026-11-25T10:00:00Z',
    depositConfirmedAt: '2026-11-20T10:00:00Z',
    depositWaived: false,
    lastConfirmationBlock: null,
    riskStatus: 'normal',
    eventDate: FUTURE,
    dateTbd: false,
    internalNotes: null,
    ...overrides,
  }
}

function input(overrides: Partial<Omit<NextStepInput, 'facts'>> & { facts?: Partial<HireReadinessFacts> } = {}): NextStepInput {
  const { facts: factOverrides, ...rest } = overrides
  return {
    todayIso: TODAY,
    facts: facts(factOverrides),
    rooms: [DINING, BAR],
    conflicts: null,
    holdExpiry: null,
    depositAmount: 250,
    contractOutOfDate: false,
    balanceOutstanding: 0,
    balanceDueDate: null,
    refundOwed: 0,
    refundDueBy: null,
    ...rest,
  }
}

describe('nextStepFor: cancelled and completed', () => {
  it('a cancelled booking that still owes a refund: process it, staff', () => {
    const next = nextStepFor(input({ facts: { status: 'cancelled' }, refundOwed: 120, refundDueBy: '2026-12-12' }))
    expect(next).toMatchObject({ key: 'refund_owed', headline: 'Process the refund', waitingOn: 'staff', action: { kind: 'process_refund', label: 'Process Refund' } })
    expect(next.detail).toContain('£120.00')
    expect(next.detail).toMatch(/Saturday,? 12 December/)
  })

  it('a cancelled booking with nothing owed needs nothing', () => {
    expect(nextStepFor(input({ facts: { status: 'cancelled' } }))).toMatchObject({ waitingOn: 'nobody', action: null })
  })

  it('a completed booking needs nothing', () => {
    expect(nextStepFor(input({ facts: { status: 'completed' }, refundOwed: 50 }))).toMatchObject({ key: 'completed', waitingOn: 'nobody', action: null })
  })
})

describe('nextStepFor: a draft before the deposit', () => {
  it('no room: add it', () => {
    expect(nextStepFor(input({ facts: { rooms: [] } }))).toMatchObject({
      key: 'add_room',
      headline: 'Add the room',
      waitingOn: 'staff',
      action: { kind: 'add_room', label: 'Add Room' },
    })
  })

  it('no guest count: add it', () => {
    expect(nextStepFor(input({ facts: { guestCount: null } }))).toMatchObject({
      key: 'add_guest_count',
      headline: 'Add the guest count',
      action: { kind: 'set_guest_count', label: 'Add Guest Count' },
    })
  })

  it('neither: one step for both, the room first', () => {
    const next = nextStepFor(input({ facts: { rooms: [], guestCount: null } }))
    expect(next).toMatchObject({ key: 'add_room_and_guests', headline: 'Add the room and the guest count', action: { kind: 'add_room' } })
    expect(next.blockers.map((blocker) => blocker.code)).toEqual(['no_room', 'no_guest_count'])
  })

  it('the room comes before an unconfirmed deposit', () => {
    const next = nextStepFor(input({ facts: { rooms: [], depositPaidDate: null, depositConfirmedAt: null } }))
    expect(next.key).toBe('add_room')
  })

  it('a deposit still to be confirmed: confirm it and send the contract, staff', () => {
    const next = nextStepFor(input({ facts: { depositPaidDate: null, depositConfirmedAt: null, contractSentAt: null } }))
    expect(next).toMatchObject({
      key: 'confirm_deposit',
      headline: 'Confirm the deposit and send the contract',
      waitingOn: 'staff',
      action: { kind: 'confirm_deposit', label: 'Confirm Deposit' },
    })
    expect(next.detail).toContain('£250.00')
  })

  it('an unconfirmed deposit comes before a missing contract and a pending risk review', () => {
    const next = nextStepFor(input({ facts: { depositPaidDate: null, depositConfirmedAt: null, contractSentAt: null, riskStatus: 'high' } }))
    expect(next.key).toBe('confirm_deposit')
  })

  it('a deposit requested and unpaid: waiting on the customer, with the hold date, and a way to record a payment', () => {
    const next = nextStepFor(input({ facts: { depositPaidDate: null }, holdExpiry: '2026-12-12T12:00:00Z' }))
    expect(next).toMatchObject({
      key: 'awaiting_deposit',
      headline: 'Waiting for the customer to pay the deposit',
      waitingOn: 'customer',
      action: { kind: 'record_deposit_payment', label: 'Record Payment' },
    })
    expect(next.detail).toContain('£250.00 deposit requested.')
    expect(next.detail).toMatch(/The hold runs until Saturday,? 12 December\./)
  })

  it('the hold date is the London day, so 23:30 UTC in summer is the next morning', () => {
    const summer = nextStepFor(input({ todayIso: '2026-07-01', facts: { depositPaidDate: null, eventDate: '2026-09-01' }, holdExpiry: '2026-07-10T23:30:00Z' }))
    expect(summer.detail).toMatch(/Saturday,? 11 July/)
    const winter = nextStepFor(input({ facts: { depositPaidDate: null }, holdExpiry: '2026-12-12T23:30:00Z' }))
    expect(winter.detail).toMatch(/Saturday,? 12 December/)
  })

  it('says when the hold has run out, runs out today, or was never set', () => {
    expect(nextStepFor(input({ facts: { depositPaidDate: null }, holdExpiry: '2026-12-01T12:00:00Z' })).detail).toMatch(/The hold ran out on Tuesday,? 1 December\./)
    expect(nextStepFor(input({ facts: { depositPaidDate: null }, holdExpiry: '2026-12-05T18:00:00Z' })).detail).toContain('The hold runs out today.')
    expect(nextStepFor(input({ facts: { depositPaidDate: null }, holdExpiry: null })).detail).toContain('No hold date is set.')
  })
})

describe('nextStepFor: a draft with its deposit paid or waived but blocked', () => {
  it('contract not sent: send it', () => {
    expect(nextStepFor(input({ facts: { contractSentAt: null } }))).toMatchObject({
      key: 'send_contract',
      headline: 'Send the contract',
      waitingOn: 'staff',
      action: { kind: 'send_contract', label: 'Email Contract' },
    })
  })

  it('deposit taken before the contract went out: waiting for the customer to sign, with a way to record acceptance', () => {
    expect(
      nextStepFor(input({ facts: { depositPaidDate: '2026-11-10T10:00:00Z', contractSentAt: '2026-11-20T10:00:00Z' } })),
    ).toMatchObject({
      key: 'awaiting_signature',
      headline: 'Waiting for the customer to sign',
      waitingOn: 'customer',
      action: { kind: 'record_acceptance', label: 'Record Acceptance Another Way' },
    })
  })

  it('a deposit paid after the contract went out is acceptance, so nothing waits on a signature', () => {
    expect(nextStepFor(input({ facts: { depositPaidDate: '2026-11-25T10:00:00Z' } })).key).toBe('confirm_booking')
  })

  it.each(['high', 'gm_approval_required'])('risk %s: a manager approves it', (riskStatus) => {
    expect(nextStepFor(input({ facts: { riskStatus } }))).toMatchObject({
      key: 'approve_risk',
      headline: 'Approve the risk',
      waitingOn: 'manager',
      action: { kind: 'approve_risk', label: 'Approve the Risk' },
    })
  })

  it('risk rejected: a manager, with no button', () => {
    expect(nextStepFor(input({ facts: { riskStatus: 'rejected' } }))).toMatchObject({ key: 'risk_rejected', waitingOn: 'manager', action: null })
  })

  it('another booking holds the room: staff, no button, says what clashes', () => {
    const next = nextStepFor(input({ conflicts: [{ space_name: 'The Dining Room', customer_name: 'Pat', booking_status: 'confirmed' }] }))
    expect(next).toMatchObject({ key: 'space_conflict', waitingOn: 'staff', action: null })
    expect(next.detail).toContain('The Dining Room')
  })

  it('more guests than the room holds: staff, no button, says what to change', () => {
    const next = nextStepFor(input({ facts: { guestCount: 120 } }))
    expect(next).toMatchObject({ key: 'over_capacity', waitingOn: 'staff', action: null })
    expect(next.detail).toContain('lower the guest count')
  })

  it('checks that could not run: try again', () => {
    expect(nextStepFor(input({ checkFailed: true }))).toMatchObject({ key: 'check_failed', waitingOn: 'staff', action: { kind: 'try_again', label: 'Try Again' } })
  })

  it('follows the rule\'s order: a clash, then the contract, then the risk review', () => {
    const next = nextStepFor(
      input({
        conflicts: [{ space_name: 'The Bar', customer_name: null, booking_status: 'draft' }],
        facts: { contractSentAt: null, riskStatus: 'high' },
      }),
    )
    expect(next.key).toBe('space_conflict')
    expect(next.blockers.map((blocker) => blocker.code)).toEqual(['space_conflict', 'contract_not_sent', 'risk_review'])
    expect(nextStepFor(input({ facts: { contractSentAt: null, riskStatus: 'high' } })).key).toBe('send_contract')
    expect(nextStepFor(input({ facts: { riskStatus: 'high' } })).key).toBe('approve_risk')
  })

  it('a waived deposit counts as settled', () => {
    expect(nextStepFor(input({ facts: { depositPaidDate: null, depositWaived: true, contractSentAt: null }, depositAmount: 0 })).key).toBe('send_contract')
  })

  it('settled and nothing blocking: confirm it by hand, as a fallback', () => {
    expect(nextStepFor(input())).toMatchObject({
      key: 'confirm_booking',
      headline: 'Confirm the booking',
      waitingOn: 'staff',
      action: { kind: 'confirm_booking', label: 'Confirm Booking' },
      blockers: [],
    })
  })
})

describe('nextStepFor: the cases the brief did not name', () => {
  it('a draft with no deposit asked for is judged as staff confirming by hand: a sent contract is enough', () => {
    const none = { depositPaidDate: null, depositConfirmedAt: null }
    expect(nextStepFor(input({ depositAmount: 0, facts: none })).key).toBe('confirm_booking')
    expect(nextStepFor(input({ depositAmount: 0, facts: { ...none, contractSentAt: null } })).key).toBe('send_contract')
  })

  it('a draft whose date is still to be confirmed waits on the customer, never "confirm it"', () => {
    expect(nextStepFor(input({ facts: { dateTbd: true } }))).toMatchObject({ key: 'date_tbd', waitingOn: 'customer', action: null })
  })

  it('a draft whose date has passed is nobody\'s job, so it does not bury the bookings that need someone', () => {
    expect(nextStepFor(input({ facts: { eventDate: PAST, rooms: [] } }))).toMatchObject({ key: 'draft_past', waitingOn: 'nobody', action: null })
  })
})

describe('nextStepFor: a confirmed booking', () => {
  const confirmed = { status: 'confirmed', contractAcceptedAt: '2026-11-26T10:00:00Z' }

  it('contract out of date: send the updated one, ahead of any money', () => {
    expect(nextStepFor(input({ facts: confirmed, contractOutOfDate: true, balanceOutstanding: 400, balanceDueDate: PAST }))).toMatchObject({
      key: 'send_updated_contract',
      headline: 'Send the updated contract',
      waitingOn: 'staff',
      action: { kind: 'send_contract', label: 'Email Contract' },
    })
  })

  it('balance due today or overdue: record it, staff', () => {
    const overdue = nextStepFor(input({ facts: confirmed, balanceOutstanding: 400, balanceDueDate: PAST }))
    expect(overdue).toMatchObject({ key: 'record_balance', headline: 'Record the balance payment', waitingOn: 'staff', action: { kind: 'record_balance_payment', label: 'Record Payment' } })
    expect(overdue.detail).toContain('£400.00 balance was due')
    expect(nextStepFor(input({ facts: confirmed, balanceOutstanding: 400, balanceDueDate: TODAY })).detail).toBe('£400.00 balance is due today.')
  })

  it('balance not yet due: waiting on the customer, with the due date', () => {
    const due = shiftIsoDate(TODAY, 10) as string
    const next = nextStepFor(input({ facts: confirmed, balanceOutstanding: 400, balanceDueDate: due }))
    expect(next).toMatchObject({ key: 'awaiting_balance', waitingOn: 'customer', action: null })
    expect(next.detail).toBe(`£400.00 is due by ${formatDateInLondon(due, LONG_DAY)}.`)
  })

  it('nothing owing and the event still to come: all set for the date, nobody', () => {
    const next = nextStepFor(input({ facts: confirmed }))
    expect(next).toMatchObject({ key: 'all_set', waitingOn: 'nobody', action: null })
    expect(next.headline).toBe(`All set for ${formatDateInLondon(FUTURE, LONG_DAY)}`)
  })

  it('the event is today and nothing is owing: still all set', () => {
    expect(nextStepFor(input({ facts: { ...confirmed, eventDate: TODAY } })).key).toBe('all_set')
  })

  it('the event has passed and nothing is owing: close it out, staff', () => {
    expect(nextStepFor(input({ facts: { ...confirmed, eventDate: PAST } }))).toMatchObject({
      key: 'close_out',
      headline: 'Close out the booking',
      waitingOn: 'staff',
      action: { kind: 'close_out', label: 'Close Out' },
    })
  })

  it('the event has passed with a balance owing: the balance first', () => {
    expect(nextStepFor(input({ facts: { ...confirmed, eventDate: PAST }, balanceOutstanding: 80 })).key).toBe('record_balance')
  })

  it('a balance held on an invoice (null) is not chased here', () => {
    expect(nextStepFor(input({ facts: confirmed, balanceOutstanding: null })).key).toBe('all_set')
  })

  it('a confirmed booking with its date still to be confirmed waits on the customer', () => {
    expect(nextStepFor(input({ facts: { ...confirmed, dateTbd: true } })).key).toBe('date_tbd')
  })
  describe('rooms and guests on an upcoming confirmed booking', () => {
    it('no room: add it, staff, with the Add Room button and wording that fits a confirmed booking', () => {
      const next = nextStepFor(input({ facts: { ...confirmed, rooms: [] } }))
      expect(next).toMatchObject({ key: 'add_room', headline: 'Add the room', waitingOn: 'staff', action: { kind: 'add_room', label: 'Add Room' } })
      expect(next.detail).toContain('confirmed')
      expect(next.detail).not.toContain('before this booking can be confirmed')
    })

    it('no guest count: add it, staff', () => {
      expect(nextStepFor(input({ facts: { ...confirmed, guestCount: null } }))).toMatchObject({
        key: 'add_guest_count',
        headline: 'Add the guest count',
        waitingOn: 'staff',
        action: { kind: 'set_guest_count', label: 'Add Guest Count' },
      })
    })

    it('neither: one step for both', () => {
      expect(nextStepFor(input({ facts: { ...confirmed, rooms: [], guestCount: null } }))).toMatchObject({
        key: 'add_room_and_guests',
        headline: 'Add the room and the guest count',
        action: { kind: 'add_room' },
      })
    })

    it('more guests than the room holds: staff, no button', () => {
      expect(nextStepFor(input({ facts: { ...confirmed, guestCount: 120 } }))).toMatchObject({
        key: 'over_capacity',
        headline: 'More guests than the room holds',
        waitingOn: 'staff',
        action: null,
      })
    })

    it('a manager\'s capacity override that covers the guests clears it', () => {
      const override = { maxGuests: 130, layout: null, spaceIds: [DINING.id], reason: 'Wedding', grantedAt: '2026-11-01T10:00:00Z', grantedBy: null }
      expect(nextStepFor(input({ facts: { ...confirmed, guestCount: 120, override } })).key).toBe('all_set')
    })

    it('a past confirmed booking keeps its balance and close-out steps', () => {
      expect(nextStepFor(input({ facts: { ...confirmed, eventDate: PAST, rooms: [] } })).key).toBe('close_out')
      expect(nextStepFor(input({ facts: { ...confirmed, eventDate: PAST, rooms: [] }, balanceOutstanding: 50 })).key).toBe('record_balance')
    })

    it('an event today is still upcoming', () => {
      expect(nextStepFor(input({ facts: { ...confirmed, eventDate: TODAY, rooms: [] } })).key).toBe('add_room')
    })

    it('priority: a stale contract, then the rooms, then the balance', () => {
      const base = { facts: { ...confirmed, rooms: [] as HireRoom[] }, balanceOutstanding: 400, balanceDueDate: PAST }
      expect(nextStepFor(input({ ...base, contractOutOfDate: true })).key).toBe('send_updated_contract')
      expect(nextStepFor(input(base)).key).toBe('add_room')
      expect(nextStepFor(input({ ...base, facts: confirmed })).key).toBe('record_balance')
    })
  })
})

describe('who needs to act', () => {
  it('needs attention means staff or a manager, not the customer or nobody', () => {
    expect(needsAttention({ waitingOn: 'staff' })).toBe(true)
    expect(needsAttention({ waitingOn: 'manager' })).toBe(true)
    expect(needsAttention({ waitingOn: 'customer' })).toBe(false)
    expect(needsAttention({ waitingOn: 'nobody' })).toBe(false)
  })

  it('lists only staff and manager bookings, soonest event first, across however many there are', () => {
    const entries = [
      { id: 'late', eventDate: '2027-02-01', next: { waitingOn: 'staff' as const } },
      { id: 'waiting', eventDate: '2026-12-20', next: { waitingOn: 'customer' as const } },
      { id: 'soon', eventDate: '2026-12-10', next: { waitingOn: 'manager' as const } },
      { id: 'done', eventDate: '2026-12-11', next: { waitingOn: 'nobody' as const } },
      { id: 'middle', eventDate: '2027-01-05', next: { waitingOn: 'staff' as const } },
    ]
    expect(attentionIdsSoonestFirst(entries)).toEqual(['soon', 'middle', 'late'])
  })
})

describe('the balance the bar uses', () => {
  const items = [{ quantity: 1, unit_price: 100, line_total: 100, vat_rate: 20 }]

  it('is the VAT-inclusive total less payments, plus issued extras, and never below nothing', () => {
    expect(balanceOutstandingFromItems({ items, paid: 20 })).toBe(100)
    expect(balanceOutstandingFromItems({ items, paid: 20, extraCharges: 30 })).toBe(130)
    expect(balanceOutstandingFromItems({ items, paid: 500 })).toBe(0)
  })
})

describe('loadNextStepForBooking', () => {
  beforeEach(() => { state.calls = 0; state.next = async () => [] })

  const booking = {
    id: 'b1',
    status: 'draft',
    event_date: FUTURE,
    date_tbd: false,
    deposit_amount: 250,
    hold_expiry: null,
    items: [],
    payments: [],
    invoice_id: null,
    contract_sent_at: '2026-11-20T10:00:00Z',
  } as never

  it('asks the diary once for a draft and reports a clash', async () => {
    state.next = async () => [{ space_name: 'The Bar', customer_name: 'Kim', booking_status: 'confirmed' }]
    const next = await loadNextStepForBooking({ booking, facts: facts(), rooms: [DINING, BAR], refundedTotal: 0, todayIso: TODAY })
    expect(state.calls).toBe(1)
    expect(next.key).toBe('space_conflict')
  })

  it('never throws when the diary cannot be read: the step is "try again"', async () => {
    state.next = async () => { throw new Error('diary down') }
    const next = await loadNextStepForBooking({ booking, facts: facts(), rooms: [DINING, BAR], refundedTotal: 0, todayIso: TODAY })
    expect(next.key).toBe('check_failed')
  })

  it('does not ask the diary about a confirmed booking, and reads an invoice\'s own balance', async () => {
    const invoiced = { ...(booking as object), status: 'confirmed', invoice_id: 'inv-1', invoice_balance_total: 75, balance_due_date: PAST } as never
    const next = await loadNextStepForBooking({ booking: invoiced, facts: facts({ status: 'confirmed', contractAcceptedAt: '2026-11-26T10:00:00Z' }), rooms: [DINING], refundedTotal: 0, todayIso: TODAY })
    expect(state.calls).toBe(0)
    expect(next).toMatchObject({ key: 'record_balance' })
    expect(next.detail).toContain('£75.00')
  })

  it('subtracts the refunds already made from what a cancellation promised', async () => {
    const cancelled = { ...(booking as object), status: 'cancelled', refund_due_amount: 250, refund_due_by: '2026-12-12' } as never
    const next = await loadNextStepForBooking({ booking: cancelled, facts: facts({ status: 'cancelled' }), rooms: [DINING], refundedTotal: 100, todayIso: TODAY })
    expect(next.key).toBe('refund_owed')
    expect(next.detail).toContain('£150.00')
  })
})
