import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

/**
 * Two of the ways a blocked draft is asked again whether it can now be confirmed: a manager
 * approving the risk (setRiskStatus), and a booking edit that changes the guests, layout, date or
 * times while the booking stays a draft (updateBooking). The others are tested beside the code
 * they hang off (signing completion hooks, sending the contract, recording an acceptance, items,
 * the capacity override, the daily monitor).
 *
 * confirmIfReady itself is tested in privateBookingConfirmIfReady.test.ts.
 */

const state = vi.hoisted(() => ({ db: null as any, grants: [] as string[] }))
const confirmIfReady = vi.hoisted(() => vi.fn(async () => ({ confirmed: false, blockers: [] })))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.db) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    ...state.db,
    from: (table: string) => state.db.from(table),
    auth: { getUser: async () => ({ data: { user: { id: 'manager-1' } } }) },
  })),
}))
vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(async (_module: string, action: string) => state.grants.includes(action)),
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn(() => Promise.resolve()) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
vi.mock('@/lib/analytics/events', () => ({ recordAnalyticsEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn(async () => undefined), reportPaymentAlert: vi.fn() }))
vi.mock('@/lib/google-calendar', () => ({
  syncCalendarEvent: vi.fn(),
  deleteCalendarEvent: vi.fn(),
  isCalendarConfigured: vi.fn(() => false),
}))
vi.mock('@/lib/private-bookings/messenger', () => ({
  sendPrivateBookingMessage: vi.fn(async () => ({ success: true, sent: true, channel: 'sms' })),
}))
vi.mock('@/services/private-bookings/conflicts', async () => {
  const actual = await vi.importActual<typeof import('@/services/private-bookings/conflicts')>('@/services/private-bookings/conflicts')
  return { ...actual, findBookingConflicts: vi.fn(async () => []), getBookingConflictSummary: vi.fn(async () => []) }
})
vi.mock('@/services/private-bookings/confirmation', async () => {
  const actual = await vi.importActual<typeof import('@/services/private-bookings/confirmation')>('@/services/private-bookings/confirmation')
  return { ...actual, confirmIfReady }
})

import { setRiskStatus } from '@/app/actions/privateBookingWorkflow'
import { updateBooking } from '@/services/private-bookings'

const BOOKING_ID = '11111111-1111-4111-8111-111111111111'
const DINING = { id: 'space-dining', name: 'The Dining Room', capacity_seated: 26, capacity_standing: 50, blocks_all_spaces: false, active: true, display_order: 1 }

function seed(booking: Record<string, unknown> = {}): void {
  state.db = createFakeSupabase({
    private_bookings: [
      {
        id: BOOKING_ID,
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
        deposit_amount: 250,
        deposit_paid_date: '2026-11-29T10:00:00.000Z',
        deposit_waived: false,
        balance_due_date: '2027-01-29',
        total_amount: 1200,
        contract_sent_at: '2026-12-01T10:00:00.000Z',
        contract_accepted_at: null,
        risk_status: 'gm_approval_required',
        ...booking,
      },
    ],
    private_bookings_with_details: [{ id: BOOKING_ID, gross_total: 1440, calculated_total: 1200 }],
    private_booking_items: [{ id: 'item-room', booking_id: BOOKING_ID, item_type: 'space', space_id: DINING.id, display_order: 0 }],
    venue_spaces: [DINING],
    private_booking_audit: [],
    private_booking_sms_queue: [],
    private_booking_payments: [],
    customers: [{ id: 'customer-1', email: 'alex@example.com', mobile_number: '+447700900123' }],
  })
  state.db.rpc = vi.fn(async () => ({ data: null, error: null }))
}

const saved = (): Record<string, any> => state.db.tables.private_bookings[0]

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-05T09:00:00.000Z'))
  state.grants = ['gm_override', 'edit']
  confirmIfReady.mockImplementation(async () => ({ confirmed: false, blockers: [] }))
  seed()
})
afterEach(() => vi.useRealTimers())

describe('a manager approving the risk', () => {
  it('asks whether the paid draft can now be confirmed', async () => {
    const result = await setRiskStatus(BOOKING_ID, 'approved', 'Checked the plans with the host')

    expect(result).toEqual({ success: true })
    expect(saved().risk_status).toBe('approved')
    expect(confirmIfReady).toHaveBeenCalledWith(BOOKING_ID, 'risk_approved', { performedByUserId: 'manager-1' })
  })

  it('does not ask for any other change of risk', async () => {
    await setRiskStatus(BOOKING_ID, 'high', 'Outside food is planned')

    expect(confirmIfReady).not.toHaveBeenCalled()
  })

  it('does not ask when the user may not approve it', async () => {
    state.grants = ['edit']

    const result = await setRiskStatus(BOOKING_ID, 'approved', 'Checked')

    expect(result.error).toBeTruthy()
    expect(confirmIfReady).not.toHaveBeenCalled()
  })

  it('still reports success when the re-check rejects', async () => {
    confirmIfReady.mockRejectedValueOnce(new Error('database down'))

    await expect(setRiskStatus(BOOKING_ID, 'approved', 'Checked')).resolves.toEqual({ success: true })
    expect(saved().risk_status).toBe('approved')
  })
})

describe('editing a draft', () => {
  it.each([
    ['the guest count', { guest_count: 30 }],
    ['the layout', { layout: 'standing' as const }],
    ['the date', { event_date: '2027-02-19' }],
    ['the start time', { start_time: '18:00' }],
  ])('asks again when %s changes and it stays a draft', async (_label, change) => {
    await updateBooking(BOOKING_ID, change, 'user-1')

    expect(confirmIfReady).toHaveBeenCalledWith(BOOKING_ID, 'booking_edited', { performedByUserId: 'user-1' })
  })

  it('does not ask when only something else changes', async () => {
    await updateBooking(BOOKING_ID, { internal_notes: 'Spoke to the host' }, 'user-1')

    expect(confirmIfReady).not.toHaveBeenCalled()
  })

  it('does not ask when the booking was already confirmed', async () => {
    seed({ status: 'confirmed', risk_status: 'normal' })

    await updateBooking(BOOKING_ID, { guest_count: 30 }, 'user-1')

    expect(confirmIfReady).not.toHaveBeenCalled()
  })

  it('still saves the edit when the re-check rejects', async () => {
    confirmIfReady.mockRejectedValueOnce(new Error('database down'))

    await updateBooking(BOOKING_ID, { guest_count: 30 }, 'user-1')

    expect(saved().guest_count).toBe(30)
  })
})
