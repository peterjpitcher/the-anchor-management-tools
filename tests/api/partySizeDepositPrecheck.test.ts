import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * Review of 12 December 2026. The party size was saved first and the deposit step ran afterwards in
 * a try/catch that only warned, so a party growing across the 7-guest line could stay confirmed
 * with no deposit asked for. The deposit step is now checked before anything is saved. Only the
 * deposit step's writes are mocked: the check is the real one.
 */

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  updateSeats: vi.fn(),
  applyTransition: vi.fn(),
}))

vi.mock('@/lib/foh/api-auth', () => ({
  requireBohTableBookingPermission: mocks.permission,
  requireFohPermission: mocks.permission,
  tableBookingsManagerCheck: vi.fn(() => async () => false),
}))
vi.mock('@/lib/events/staff-seat-updates', () => ({
  updateTableBookingPartySizeWithLinkedEventSeats: mocks.updateSeats,
  mapSeatUpdateBlockedReason: (reason: string) => reason,
  PartySizeUpdateFailedAfterMoveError: class extends Error {},
  ChristmasCourseValidationError: class extends Error {},
}))
vi.mock('@/lib/table-bookings/staff-deposit-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/staff-deposit-transitions')>()),
  applyPartySizeDepositTransition: mocks.applyTransition,
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/twilio', () => ({ sendSMS: vi.fn() }))
vi.mock('@/lib/table-bookings/bookings', () => ({
  createTablePaymentToken: vi.fn(),
  sendTableBookingRescheduledNotificationIfAllowed: vi.fn(async () => null),
}))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
vi.mock('@/lib/table-bookings/preorder', () => ({ syncPreorderCovers: vi.fn(async () => ({ removed: [] })) }))
vi.mock('@/lib/table-bookings/party-limit', () => ({
  PARTY_SIZE_INPUT_CEILING: 100,
  readStaffPartyLimit: vi.fn(async () => 60),
  staffChristmasPartyLimitMessage: () => 'too many',
  staffPartyLimitMessage: () => 'too many',
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.orangejelly.co.uk' }))

import { POST as postFohPartySize } from '@/app/api/foh/bookings/[id]/party-size/route'

const ID = 'aaaaaaaa-0000-4000-8000-000000000001'
const NOW = new Date('2026-12-12T10:00:00.000Z')
const IN_TEN_DAYS = '2026-12-22T19:00:00.000Z'
const IN_SIX_HOURS = '2026-12-12T16:00:00.000Z'
const TWO_HOURS_AGO = '2026-12-12T08:00:00.000Z'

function supabase(row: Record<string, unknown>) {
  return {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(async () => ({
            data: {
              id: ID,
              party_size: 5,
              committed_party_size: 5,
              status: 'confirmed',
              payment_status: null,
              customer_id: 'customer-1',
              booking_date: '2026-12-22',
              booking_type: 'regular',
              start_datetime: IN_TEN_DAYS,
              booking_period_id: null,
              seated_at: null,
              left_at: null,
              deposit_waived: false,
              deposit_amount: null,
              deposit_amount_locked: null,
              ...row,
            },
            error: null,
          })),
        })),
      })),
    })),
  }
}

async function changeTo(partySize: number, row: Record<string, unknown> = {}, body: Record<string, unknown> = {}) {
  mocks.permission.mockResolvedValue({ ok: true, userId: 'user-1', supabase: supabase(row) })
  const response = await postFohPartySize(
    new NextRequest(`https://management.orangejelly.co.uk/api/foh/bookings/${ID}/party-size`, {
      method: 'POST',
      body: JSON.stringify({ party_size: partySize, ...body }),
    }),
    { params: Promise.resolve({ id: ID }) },
  )
  return { status: response.status, body: await response.json() }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mocks.updateSeats.mockResolvedValue({
    state: 'updated',
    table_booking_id: ID,
    event_booking_id: null,
    old_party_size: 5,
    new_party_size: 8,
    delta: 3,
    updated_booking: { id: ID, party_size: 8, committed_party_size: 8, updated_at: NOW.toISOString() },
  })
  mocks.applyTransition.mockResolvedValue({ state: 'unchanged' })
})
afterEach(() => vi.useRealTimers())

describe('a party growing across the deposit line is checked before the size is saved', () => {
  it('refuses, and saves nothing, when the booking has no customer to send the deposit to', async () => {
    const { status, body } = await changeTo(8, { customer_id: null }, { send_sms: true })
    expect(status).toBe(409)
    expect(body.error).toMatch(/no customer/i)
    expect(mocks.updateSeats).not.toHaveBeenCalled()
    expect(mocks.applyTransition).not.toHaveBeenCalled()
  })

  it('refuses, and saves nothing, when the booking has started and nobody is seated', async () => {
    const { status, body } = await changeTo(8, { start_datetime: TWO_HOURS_AGO }, { send_sms: true })
    expect(status).toBe(409)
    expect(body.error).toMatch(/already started/i)
    expect(mocks.updateSeats).not.toHaveBeenCalled()
  })

  it('refuses a hold the guest would not be told about, and says what to do', async () => {
    const { status, body } = await changeTo(8, {}, { send_sms: false })
    expect(status).toBe(409)
    expect(body.error).toBe(
      'A party of 8 owes a £80.00 deposit and would be held for it, but you have chosen not to message the guest. They would not know, and the booking would be cancelled after 24 hours. Send the message, or waive the deposit first.',
    )
    expect(mocks.updateSeats).not.toHaveBeenCalled()
  })

  it('happy paths are unchanged', async () => {
    // Told, 10 days ahead: becomes a hold, as before.
    expect((await changeTo(8, {}, { send_sms: true })).status).toBe(200)
    expect(mocks.updateSeats).toHaveBeenCalledTimes(1)
    expect(mocks.applyTransition).toHaveBeenCalledTimes(1)

    // Not told, but inside 24 hours: stays confirmed, nothing would cancel it.
    vi.clearAllMocks()
    mocks.updateSeats.mockResolvedValue({ state: 'updated', event_booking_id: null, new_party_size: 8, updated_booking: { id: ID, party_size: 8 } })
    mocks.applyTransition.mockResolvedValue({ state: 'unchanged' })
    expect((await changeTo(8, { start_datetime: IN_SIX_HOURS }, { send_sms: false })).status).toBe(200)
    expect(mocks.updateSeats).toHaveBeenCalledTimes(1)

    // Not told, but under the line: no deposit, no refusal.
    vi.clearAllMocks()
    mocks.updateSeats.mockResolvedValue({ state: 'updated', event_booking_id: null, new_party_size: 6, updated_booking: { id: ID, party_size: 6 } })
    mocks.applyTransition.mockResolvedValue({ state: 'unchanged' })
    expect((await changeTo(6, {}, { send_sms: false })).status).toBe(200)

    // Already seated and not told: the deposit is skipped, never a refusal.
    vi.clearAllMocks()
    mocks.updateSeats.mockResolvedValue({ state: 'updated', event_booking_id: null, new_party_size: 8, updated_booking: { id: ID, party_size: 8 } })
    mocks.applyTransition.mockResolvedValue({ state: 'deposit_not_required_seated', message: 'x' })
    expect((await changeTo(8, { seated_at: TWO_HOURS_AGO }, { send_sms: false })).status).toBe(200)

    // A manager waiver: nothing to ask, whatever the message choice.
    vi.clearAllMocks()
    mocks.updateSeats.mockResolvedValue({ state: 'updated', event_booking_id: null, new_party_size: 8, updated_booking: { id: ID, party_size: 8 } })
    mocks.applyTransition.mockResolvedValue({ state: 'unchanged' })
    expect((await changeTo(8, { deposit_waived: true }, { send_sms: false })).status).toBe(200)

    // Already over the line when taken, so no deposit was ever asked for and none is now.
    vi.clearAllMocks()
    mocks.updateSeats.mockResolvedValue({ state: 'updated', event_booking_id: null, new_party_size: 11, updated_booking: { id: ID, party_size: 11 } })
    mocks.applyTransition.mockResolvedValue({ state: 'unchanged' })
    expect((await changeTo(11, { party_size: 9 }, { send_sms: false })).status).toBe(200)

    // A deposit already owed: the hold exists, so growing is re-priced, not refused.
    vi.clearAllMocks()
    mocks.updateSeats.mockResolvedValue({ state: 'updated', event_booking_id: null, new_party_size: 9, updated_booking: { id: ID, party_size: 9 } })
    mocks.applyTransition.mockResolvedValue({ state: 'deposit_repriced', previousAmount: 80, depositAmount: 90, message: 'x' })
    expect((await changeTo(9, { party_size: 8, status: 'pending_payment', payment_status: 'pending', deposit_amount: 80 }, { send_sms: false })).status).toBe(200)
  })
})
