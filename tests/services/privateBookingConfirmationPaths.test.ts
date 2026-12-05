import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

/**
 * Characterisation of the three ways a draft private hire becomes confirmed, written before the
 * three were moved onto one rule (src/services/private-bookings/confirmation.ts):
 *
 *  (a) a deposit is recorded (PayPal or by hand): finalizeDepositPayment
 *  (b) the deposit is waived to 0: updateDepositAmount
 *  (c) staff change the status to Confirmed: updateBookingStatus
 *
 * Tests whose name carries "DELIBERATE CHANGE" pin behaviour that the one rule changed on
 * purpose (owner decision, 5 December 2026); every other test pins what has always happened.
 */

const state = vi.hoisted(() => ({
  db: null as any,
  conflicts: [] as Array<{ space_name: string; customer_name: string | null; booking_status: string }>,
  hasGmOverride: false,
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.db) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => state.db) }))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn(() => Promise.resolve()) }))
vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(async (_module: string, action: string) => action === 'gm_override' && state.hasGmOverride),
}))
const recordAnalyticsEvent = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent }))
const reportPaymentAlert = vi.hoisted(() => vi.fn(async () => ({ sent: true })))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn(async () => undefined), reportPaymentAlert }))
vi.mock('@/lib/google-calendar', () => ({
  syncCalendarEvent: vi.fn(),
  deleteCalendarEvent: vi.fn(),
  isCalendarConfigured: vi.fn(() => false),
}))
vi.mock('@/lib/private-bookings/messenger', () => ({
  sendPrivateBookingMessage: vi.fn(async () => ({ success: true, sent: true, channel: 'sms' })),
}))
vi.mock('@/lib/email/private-booking-emails', async () => {
  const actual = await vi.importActual<typeof import('@/lib/email/private-booking-emails')>('@/lib/email/private-booking-emails')
  return {
    ...actual,
    sendBookingConfirmationEmail: vi.fn(async () => undefined),
    sendBookingCalendarInvite: vi.fn(async () => undefined),
    sendDepositReceivedEmail: vi.fn(async () => undefined),
  }
})
vi.mock('@/services/private-bookings/conflicts', async () => {
  const actual = await vi.importActual<typeof import('@/services/private-bookings/conflicts')>('@/services/private-bookings/conflicts')
  return {
    ...actual,
    findBookingConflicts: vi.fn(async () => []),
    getBookingConflictSummary: vi.fn(async () => state.conflicts),
  }
})

import {
  finalizeDepositPayment,
  GATE_CHECK_FAILED_REASON,
  updateBookingStatus,
  updateDepositAmount,
} from '@/services/private-bookings'

const DINING = { id: 'space-dining', name: 'The Dining Room', capacity_seated: 26, capacity_standing: 50, blocks_all_spaces: false, active: true, display_order: 1 }
const NOW = new Date('2026-12-05T09:00:00.000Z')

function bookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'booking-1',
    status: 'draft',
    customer_id: 'customer-1',
    customer_first_name: 'Alex',
    customer_last_name: 'Smith',
    customer_name: 'Alex Smith',
    contact_phone: '+447700900123',
    contact_email: 'host@example.com',
    event_type: 'Birthday party',
    event_date: '2027-02-12',
    start_time: '19:00:00',
    end_time: '23:30:00',
    end_time_next_day: false,
    setup_date: null,
    setup_time: null,
    cleardown_time: null,
    guest_count: 40,
    layout: null,
    date_tbd: false,
    internal_notes: null,
    hold_expiry: '2027-01-07T23:59:59.000Z',
    deposit_amount: 250,
    deposit_paid_date: null,
    deposit_waived: false,
    deposit_confirmed_at: '2026-11-20T10:00:00.000Z',
    balance_due_date: '2027-01-29',
    total_amount: 1200,
    calendar_event_id: null,
    contract_sent_at: '2026-11-20T10:00:00.000Z',
    contract_accepted_at: null,
    risk_status: 'normal',
    ...overrides,
  }
}

function seed(booking: Record<string, unknown>, withRoom = true) {
  state.db = createFakeSupabase({
    private_bookings: [booking],
    private_bookings_with_details: [{ id: 'booking-1', gross_total: 1440, calculated_total: 1200 }],
    private_booking_items: withRoom ? [{ id: 'item-room', booking_id: 'booking-1', item_type: 'space', space_id: DINING.id, display_order: 0 }] : [],
    venue_spaces: [DINING],
    private_booking_audit: [],
    private_booking_sms_queue: [],
    private_booking_payments: [],
    customers: [{ id: 'customer-1', email: 'alex@example.com', mobile_number: '+447700900123' }],
  })
  state.db.rpc = vi.fn(async () => ({ data: null, error: null }))
}

const saved = (): Record<string, any> => state.db.tables.private_bookings[0]
const payDeposit = () => finalizeDepositPayment({ bookingId: 'booking-1', amount: 250, method: 'cash', performedByUserId: 'user-1' }, state.db)
const waive = () => updateDepositAmount('booking-1', 0, 'user-1', { waived: true, waivedReason: 'Regular customer' })
const blockedRows = () => state.db.tables.private_booking_audit.filter((row: any) => row.action === 'confirmation_blocked')

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  state.conflicts = []
  state.hasGmOverride = false
})
afterEach(() => vi.useRealTimers())

describe('(a) a deposit is recorded', () => {
  it('confirms a ready hire and counts it as confirmed', async () => {
    seed(bookingRow())
    const result = await payDeposit()
    expect(saved().status).toBe('confirmed')
    expect(result.confirmationBlocked).toBeUndefined()
    expect(blockedRows()).toHaveLength(0)
    expect(recordAnalyticsEvent).toHaveBeenCalledTimes(1)
  })

  it('stamps the acceptance when the contract was sent before the payment', async () => {
    seed(bookingRow())
    await payDeposit()
    expect(saved().contract_acceptance_method).toBe('deposit_payment')
  })

  it('holds the booking for a space clash, still records the money, and says who holds the room', async () => {
    state.conflicts = [{ space_name: 'The Dining Room', customer_name: 'Pat Jones', booking_status: 'confirmed' }]
    seed(bookingRow())
    const result = await payDeposit()
    expect(saved().deposit_paid_date).toBeTruthy()
    expect(saved().status).toBe('draft')
    expect(result.confirmationBlockedReasons).toEqual(['Space conflict: The Dining Room is held by Pat Jones (confirmed)'])
    expect(blockedRows()).toHaveLength(1)
  })

  it('holds the booking with no room, no guest count, or no contract, with the deposit wording', async () => {
    seed(bookingRow({ guest_count: null, contract_sent_at: null }), false)
    const result = await payDeposit()
    expect(saved().status).toBe('draft')
    expect(result.confirmationBlockedReasons).toEqual([
      'No room booked. Add the room the party will use, then confirm the booking.',
      'No guest count set. Add the number of guests, then confirm the booking.',
      'Contract not sent. Send the contract, or record that the customer accepted it another way, then confirm the booking.',
    ])
  })

  it('holds a high-risk booking and a booking needing General Manager approval', async () => {
    seed(bookingRow({ risk_status: 'high' }))
    const high = await payDeposit()
    expect(saved().status).toBe('draft')
    expect(high.confirmationBlockedReasons?.[0]).toMatch(/^Risk review outstanding/)

    seed(bookingRow({ risk_status: 'gm_approval_required' }))
    const gm = await payDeposit()
    expect(gm.confirmationBlockedReasons).toEqual(['General Manager approval required before confirmation (SOP §6.7)'])
  })

  it('passes a booking whose risk a manager approved', async () => {
    seed(bookingRow({ risk_status: 'approved' }))
    await payDeposit()
    expect(saved().status).toBe('confirmed')
  })

  it('DELIBERATE CHANGE: a rejected risk now holds the booking (it passed before)', async () => {
    seed(bookingRow({ risk_status: 'rejected' }))
    const result = await payDeposit()
    expect(saved().status).toBe('draft')
    expect(result.confirmationBlocked).toBe(true)
  })

  it('keeps the booking a draft when the checks cannot run', async () => {
    seed(bookingRow())
    state.db.failures.push({ table: 'private_booking_items', op: 'select', error: { message: 'connection reset' } })
    const result = await payDeposit()
    expect(saved().deposit_paid_date).toBeTruthy()
    expect(saved().status).toBe('draft')
    expect(result.confirmationBlockedReasons).toEqual([GATE_CHECK_FAILED_REASON])
  })

  it('DELIBERATE CHANGE: logs private_booking_confirmed only when the booking became confirmed', async () => {
    seed(bookingRow({ risk_status: 'high' }))
    await payDeposit()
    expect(recordAnalyticsEvent).not.toHaveBeenCalled()
  })
})

describe('(b) the deposit is waived to 0', () => {
  it('confirms a ready hire', async () => {
    seed(bookingRow({ deposit_confirmed_at: null }))
    const outcome = await waive()
    expect(saved()).toMatchObject({ status: 'confirmed', deposit_waived: true, deposit_amount: 0 })
    expect(outcome.confirmationBlockedReasons).toBeUndefined()
  })

  it('saves the waiver but holds a hire with no room', async () => {
    seed(bookingRow({ deposit_confirmed_at: null }), false)
    const outcome = await waive()
    expect(saved()).toMatchObject({ status: 'draft', deposit_waived: true })
    expect(outcome.confirmationBlockedReasons).toEqual(['No room booked. Add the room the party will use, then confirm the booking.'])
  })

  it('holds a hire when the checks cannot run', async () => {
    seed(bookingRow({ deposit_confirmed_at: null }))
    state.db.failures.push({ table: 'private_booking_items', op: 'select', error: { message: 'connection reset' } })
    const outcome = await waive()
    expect(saved().status).toBe('draft')
    expect(outcome.confirmationBlockedReasons).toEqual([GATE_CHECK_FAILED_REASON])
  })

  it('DELIBERATE CHANGE: a space clash now holds the waiver (it was not checked before)', async () => {
    state.conflicts = [{ space_name: 'The Dining Room', customer_name: 'Pat Jones', booking_status: 'confirmed' }]
    seed(bookingRow({ deposit_confirmed_at: null }))
    const outcome = await waive()
    expect(saved().status).toBe('draft')
    expect(outcome.confirmationBlockedReasons).toEqual(['Space conflict: The Dining Room is held by Pat Jones (confirmed)'])
  })

  it('DELIBERATE CHANGE: a booking needing manager approval now holds the waiver (risk was not checked before)', async () => {
    seed(bookingRow({ deposit_confirmed_at: null, risk_status: 'gm_approval_required' }))
    const outcome = await waive()
    expect(saved().status).toBe('draft')
    expect(outcome.confirmationBlockedReasons).toEqual(['General Manager approval required before confirmation (SOP §6.7)'])
  })
})

describe('(c) staff change the status to Confirmed', () => {
  it('confirms a ready hire whose deposit is waived or confirmed', async () => {
    seed(bookingRow())
    await updateBookingStatus('booking-1', 'confirmed', 'user-1')
    expect(saved().status).toBe('confirmed')
  })

  it('refuses a hire with no room, with the readiness wording', async () => {
    seed(bookingRow(), false)
    await expect(updateBookingStatus('booking-1', 'confirmed', 'user-1')).rejects.toThrow(
      'This booking cannot be confirmed yet. No room is booked for this hire.'
    )
    expect(saved().status).toBe('draft')
  })

  it('refuses a hire whose contract was never sent', async () => {
    seed(bookingRow({ contract_sent_at: null }))
    await expect(updateBookingStatus('booking-1', 'confirmed', 'user-1')).rejects.toThrow('The contract has not been sent')
  })

  it('accepts a contract that was sent but not signed (owner decision D25)', async () => {
    seed(bookingRow({ contract_accepted_at: null }))
    await updateBookingStatus('booking-1', 'confirmed', 'user-1')
    expect(saved().status).toBe('confirmed')
  })

  it('refuses when the deposit has not been confirmed to the guest', async () => {
    seed(bookingRow({ deposit_confirmed_at: null }))
    await expect(updateBookingStatus('booking-1', 'confirmed', 'user-1')).rejects.toThrow('Confirm the deposit before confirming this booking')
  })

  it('DELIBERATE CHANGE: refuses a booking needing manager approval when the user cannot approve it', async () => {
    seed(bookingRow({ risk_status: 'gm_approval_required' }))
    await expect(updateBookingStatus('booking-1', 'confirmed', 'user-1')).rejects.toThrow(
      "This booking needs a manager's approval before it can be confirmed"
    )
    expect(saved().status).toBe('draft')
    expect(saved().risk_status).toBe('gm_approval_required')
  })

  it('DELIBERATE CHANGE: a manager confirming counts as their approval of the risk, and is audited', async () => {
    state.hasGmOverride = true
    seed(bookingRow({ risk_status: 'high' }))
    await updateBookingStatus('booking-1', 'confirmed', 'manager-1')
    expect(saved()).toMatchObject({ status: 'confirmed', risk_status: 'approved' })
    const row = state.db.tables.private_booking_audit.find((entry: any) => entry.action === 'risk_approved_by_confirming')
    expect(row).toMatchObject({ booking_id: 'booking-1', performed_by: 'manager-1', old_value: 'high', new_value: 'approved' })
  })

  it('DELIBERATE CHANGE: a rejected risk is refused even for a manager', async () => {
    state.hasGmOverride = true
    seed(bookingRow({ risk_status: 'rejected' }))
    await expect(updateBookingStatus('booking-1', 'confirmed', 'manager-1')).rejects.toThrow(/rejected/)
    expect(saved().status).toBe('draft')
  })
})
