import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

/**
 * confirmIfReady: a draft whose deposit is settled is confirmed the moment its last blocker
 * clears (owner decision, 5 December 2026). A real customer paid a cash deposit on 29 November,
 * signed the contract on 4 December and stayed a draft because nothing ever asked again.
 *
 * It acts once (one conditional update), only on a real, future-dated draft with a settled
 * deposit, and never throws.
 */

const state = vi.hoisted(() => ({ db: null as any, conflicts: [] as any[] }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.db) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
const recordAnalyticsEvent = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn(async () => undefined), reportPaymentAlert: vi.fn() }))
const syncCalendarEvent = vi.hoisted(() => vi.fn(async () => 'calendar-event-1'))
vi.mock('@/lib/google-calendar', () => ({
  syncCalendarEvent,
  deleteCalendarEvent: vi.fn(),
  isCalendarConfigured: vi.fn(() => true),
}))
const sendPrivateBookingMessage = vi.hoisted(() => vi.fn(async (_input: any) => ({ success: true, sent: true, channel: 'email' })))
vi.mock('@/lib/private-bookings/messenger', () => ({ sendPrivateBookingMessage }))
const sendBookingCalendarInvite = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/email/private-booking-emails', async () => {
  const actual = await vi.importActual<typeof import('@/lib/email/private-booking-emails')>('@/lib/email/private-booking-emails')
  return { ...actual, sendBookingCalendarInvite }
})
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn(() => Promise.resolve()) }))
vi.mock('@/services/private-bookings/conflicts', async () => {
  const actual = await vi.importActual<typeof import('@/services/private-bookings/conflicts')>('@/services/private-bookings/conflicts')
  return { ...actual, getBookingConflictSummary: vi.fn(async () => state.conflicts) }
})

import { confirmIfReady } from '@/services/private-bookings/confirmation'
import { recheckConfirmation } from '@/services/private-bookings/confirmation-trigger'

const DINING = { id: 'space-dining', name: 'The Dining Room', capacity_seated: 26, capacity_standing: 50, blocks_all_spaces: false, active: true, display_order: 1 }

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
    guest_count: 40,
    layout: null,
    date_tbd: false,
    internal_notes: null,
    hold_expiry: null,
    deposit_amount: 250,
    deposit_paid_date: '2026-11-29T10:00:00.000Z',
    deposit_payment_method: 'cash',
    deposit_waived: false,
    balance_due_date: '2027-01-29',
    total_amount: 1200,
    calendar_event_id: null,
    // Paid on 29 November, contract sent on 1 December, signed on 4 December: the real case.
    contract_sent_at: '2026-12-01T10:00:00.000Z',
    contract_accepted_at: '2026-12-04T10:00:00.000Z',
    risk_status: 'normal',
    ...overrides,
  }
}

function seed(booking: Record<string, unknown> = {}, withRoom = true) {
  state.db = createFakeSupabase({
    private_bookings: [bookingRow(booking)],
    private_bookings_with_details: [{ id: 'booking-1', gross_total: 1440, calculated_total: 1200 }],
    private_booking_items: withRoom ? [{ id: 'item-room', booking_id: 'booking-1', item_type: 'space', space_id: DINING.id }] : [],
    venue_spaces: [DINING],
    private_booking_audit: [],
  })
}

const saved = (): Record<string, any> => state.db.tables.private_bookings[0]
const auditRows = (action: string) => state.db.tables.private_booking_audit.filter((row: any) => row.action === action)

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-05T09:00:00.000Z'))
  state.conflicts = []
  seed()
})
afterEach(() => vi.useRealTimers())

describe('confirmIfReady confirms a ready draft', () => {
  it('judges the deposit again inside the confirming update, so a deposit deleted in between cannot confirm', async () => {
    // The fake database does not parse `or` filters, so this pins the filter itself: the update
    // that confirms must carry the settled-deposit condition as well as "still a draft".
    const orFilters: Array<{ table: string; filter: string }> = []
    const from = state.db.from.bind(state.db)
    state.db.from = (table: string) => {
      const builder = from(table)
      const or = builder.or.bind(builder)
      builder.or = (filter: string) => {
        orFilters.push({ table, filter })
        return or(filter)
      }
      return builder
    }

    const result = await confirmIfReady('booking-1', 'contract_signed')

    expect(result.confirmed).toBe(true)
    expect(orFilters).toContainEqual({
      table: 'private_bookings',
      filter: 'deposit_paid_date.not.is.null,deposit_waived.eq.true',
    })
    // With no acting user the audit row says the app did it.
    expect(auditRows('auto_confirmed')[0]).toMatchObject({ performed_by: null, metadata: { cause: 'contract_signed', actor: 'system' } })
  })

  it('confirms it, audits the cause, and sends the confirmation and syncs the calendar', async () => {
    const result = await confirmIfReady('booking-1', 'contract_signed', { performedByUserId: 'user-1' })

    expect(result).toEqual({ confirmed: true, blockers: [] })
    expect(saved()).toMatchObject({ status: 'confirmed', cancellation_reason: null, hold_expiry: null })
    expect(auditRows('auto_confirmed')).toEqual([
      expect.objectContaining({ booking_id: 'booking-1', performed_by: 'user-1', old_value: 'draft', new_value: 'confirmed', metadata: { cause: 'contract_signed' } }),
    ])
    expect(sendPrivateBookingMessage).toHaveBeenCalledTimes(1)
    expect(sendPrivateBookingMessage.mock.calls[0][0].sms).toMatchObject({ trigger_type: 'booking_confirmed', booking_id: 'booking-1' })
    expect(syncCalendarEvent).toHaveBeenCalledTimes(1)
    expect(saved().calendar_event_id).toBe('calendar-event-1')
    expect(recordAnalyticsEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'private_booking_confirmed' }))
  })

  it('says "Booking confirmed" for a paid deposit and never "Provisional booking hold"', async () => {
    await confirmIfReady('booking-1', 'contract_signed')

    const email = await sendPrivateBookingMessage.mock.calls[0][0].email()
    const text = JSON.stringify(email)
    expect(text).toMatch(/Booking confirmed/)
    expect(text).not.toMatch(/Provisional booking hold/i)
  })

  it('says "Booking confirmed" for a waived deposit too', async () => {
    seed({ deposit_paid_date: null, deposit_waived: true, deposit_amount: 0 })

    const result = await confirmIfReady('booking-1', 'risk_approved')

    expect(result.confirmed).toBe(true)
    const email = await sendPrivateBookingMessage.mock.calls[0][0].email()
    expect(JSON.stringify(email)).toMatch(/Booking confirmed/)
    expect(JSON.stringify(email)).not.toMatch(/Provisional booking hold/i)
  })

  it('confirms once, and sends one set of messages, under two triggers a moment apart', async () => {
    const [first, second] = await Promise.all([
      confirmIfReady('booking-1', 'contract_signed'),
      confirmIfReady('booking-1', 'food_agreement_signed'),
    ])

    expect([first.confirmed, second.confirmed].filter(Boolean)).toHaveLength(1)
    expect(sendPrivateBookingMessage).toHaveBeenCalledTimes(1)
    expect(auditRows('auto_confirmed')).toHaveLength(1)
    expect(syncCalendarEvent).toHaveBeenCalledTimes(1)
  })

  it('does nothing the second time it is asked', async () => {
    await confirmIfReady('booking-1', 'contract_signed')
    sendPrivateBookingMessage.mockClear()

    const again = await confirmIfReady('booking-1', 'daily_recheck')

    expect(again).toMatchObject({ confirmed: false, reason: 'not_a_draft' })
    expect(sendPrivateBookingMessage).not.toHaveBeenCalled()
  })
})

describe('confirmIfReady leaves a booking alone', () => {
  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['completed', { status: 'completed' }],
    ['already confirmed', { status: 'confirmed' }],
  ])('when it is %s', async (_label, overrides) => {
    seed(overrides)
    const before = { ...saved() }

    const result = await confirmIfReady('booking-1', 'daily_recheck')

    expect(result).toMatchObject({ confirmed: false, reason: 'not_a_draft' })
    expect(saved()).toEqual(before)
    expect(sendPrivateBookingMessage).not.toHaveBeenCalled()
    expect(auditRows('auto_confirmed')).toHaveLength(0)
  })

  it('when the event date is in the past', async () => {
    seed({ event_date: '2026-12-04' })
    expect(await confirmIfReady('booking-1', 'daily_recheck')).toMatchObject({ confirmed: false, reason: 'event_in_past' })
    expect(saved().status).toBe('draft')
  })

  it('on the day of the event itself it still confirms', async () => {
    seed({ event_date: '2026-12-05' })
    expect((await confirmIfReady('booking-1', 'daily_recheck')).confirmed).toBe(true)
  })

  it('when the date is still to be confirmed (the column, or the older note)', async () => {
    seed({ date_tbd: true })
    expect(await confirmIfReady('booking-1', 'x')).toMatchObject({ confirmed: false, reason: 'date_to_be_confirmed' })

    const { DATE_TBD_NOTE } = await import('@/services/private-bookings/types')
    seed({ date_tbd: false, internal_notes: DATE_TBD_NOTE })
    expect(await confirmIfReady('booking-1', 'x')).toMatchObject({ confirmed: false, reason: 'date_to_be_confirmed' })
    expect(saved().status).toBe('draft')
  })

  it('when the deposit is neither paid nor waived', async () => {
    seed({ deposit_paid_date: null, deposit_waived: false })
    const result = await confirmIfReady('booking-1', 'contract_signed')
    expect(result).toMatchObject({ confirmed: false, reason: 'deposit_not_settled' })
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['deposit_outstanding'])
    expect(saved().status).toBe('draft')
  })

  it('while something still blocks it, and says what', async () => {
    seed({ risk_status: 'gm_approval_required' }, false)
    const result = await confirmIfReady('booking-1', 'contract_signed')
    expect(result.confirmed).toBe(false)
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['no_room', 'gm_approval'])
    expect(saved().status).toBe('draft')
    expect(sendPrivateBookingMessage).not.toHaveBeenCalled()
  })

  it('while a deposit paid before the contract went out has no signature', async () => {
    seed({ contract_accepted_at: null, contract_sent_at: '2026-12-01T10:00:00.000Z', deposit_paid_date: '2026-11-29T10:00:00.000Z' })
    const result = await confirmIfReady('booking-1', 'contract_sent')
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['contract_not_accepted'])
    expect(saved().status).toBe('draft')
  })

  it('while another hire holds the room', async () => {
    state.conflicts = [{ space_name: 'The Dining Room', customer_name: 'Pat Jones', booking_status: 'confirmed' }]
    const result = await confirmIfReady('booking-1', 'daily_recheck')
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['space_conflict'])
  })
})

describe('confirmIfReady never throws', () => {
  it('when a read fails: reports the check could not run and changes nothing', async () => {
    state.db.failures.push({ table: 'private_booking_items', op: 'select', error: { message: 'connection reset' } })

    const result = await confirmIfReady('booking-1', 'contract_signed')

    expect(result).toMatchObject({ confirmed: false, reason: 'check_failed' })
    expect(saved().status).toBe('draft')
  })

  it('when the confirming update fails', async () => {
    state.db.failures.push({ table: 'private_bookings', op: 'update', error: { message: 'write refused' } })

    const result = await confirmIfReady('booking-1', 'contract_signed')

    expect(result).toMatchObject({ confirmed: false, reason: 'update_failed' })
    expect(saved().status).toBe('draft')
    expect(sendPrivateBookingMessage).not.toHaveBeenCalled()
  })

  it('when the database client itself rejects', async () => {
    state.db = { from: () => { throw new Error('database down') } }

    await expect(confirmIfReady('booking-1', 'contract_signed')).resolves.toMatchObject({ confirmed: false })
  })

  it('when the client cannot even be created', async () => {
    const { createAdminClient } = await import('@/lib/supabase/admin')
    ;(createAdminClient as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('no service key')
    })

    await expect(confirmIfReady('booking-1', 'contract_signed')).resolves.toEqual({ confirmed: false, blockers: [], reason: 'error' })
  })

  it('when the messages fail: the booking stays confirmed and the failure is not raised', async () => {
    sendPrivateBookingMessage.mockRejectedValueOnce(new Error('email provider down'))

    const result = await confirmIfReady('booking-1', 'contract_signed')

    expect(result.confirmed).toBe(true)
    expect(saved().status).toBe('confirmed')
  })

  it('when the audit row cannot be written: the booking still confirms', async () => {
    state.db.failures.push({ table: 'private_booking_audit', op: 'insert', error: { message: 'audit down' } })

    expect((await confirmIfReady('booking-1', 'contract_signed')).confirmed).toBe(true)
  })

  it('the wrapper used by the triggers swallows even a rejection from confirmIfReady itself', async () => {
    state.db = { from: () => { throw new Error('database down') } }

    await expect(recheckConfirmation('booking-1', 'contract_signed')).resolves.toBeUndefined()
  })
})
