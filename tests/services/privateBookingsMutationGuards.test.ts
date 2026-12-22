import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

// The diary is clear here: this file is about something else (the clash checks fail closed and are
// tested in tests/services/privateHireNightClashes.test.ts).
vi.mock('@/services/private-bookings/conflicts', async (importOriginal) =>
  (await import('../helpers/clearDiary')).clearDiaryConflicts(importOriginal))
vi.mock('@/services/private-bookings/night-clashes', async (importOriginal) =>
  (await import('../helpers/clearDiary')).clearDiaryNight(importOriginal))

// cancelBooking works out the money before it touches the booking (BK-065); nothing paid here.
vi.mock('@/services/private-bookings/financial', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/private-bookings/financial')>()),
  getPrivateBookingCancellationOutcome: vi.fn(async () => ({
    outcome: 'no_money', refund_amount: 0, retained_amount: 0, deposit_deduction: 0, max_retainable: 0,
  })),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

vi.mock('@/services/sms-queue', () => ({
  SmsQueueService: {
    queueAndSend: vi.fn(),
  },
}))

vi.mock('@/lib/sms/customers', () => ({
  ensureCustomerForPhone: vi.fn(),
}))

vi.mock('@/lib/google-calendar', () => ({
  syncCalendarEvent: vi.fn(),
  deleteCalendarEvent: vi.fn(),
  isCalendarConfigured: vi.fn(() => false),
}))

vi.mock('@/lib/analytics/events', () => ({
  recordAnalyticsEvent: vi.fn(),
}))

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

vi.mock('@/lib/email/private-booking-emails', () => ({
  sendBookingCalendarInvite: vi.fn(() => Promise.resolve()),
}))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { SmsQueueService } from '@/services/sms-queue'
import { PrivateBookingService } from '@/services/private-bookings'
import { ensureCustomerForPhone } from '@/lib/sms/customers'
import { logger } from '@/lib/logger'

const mockedCreateClient = createClient as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedEnsureCustomerForPhone = ensureCustomerForPhone as unknown as Mock

describe('PrivateBookingService mutation row-effect guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedEnsureCustomerForPhone.mockResolvedValue({
      customerId: 'customer-1',
      resolutionError: undefined,
    })
  })

  const cancelledBooking = {
    id: 'booking-1',
    status: 'cancelled',
    contact_phone: '+447788379576',
    contact_email: 'chloe@tlc-logistics.co.uk',
    customer_first_name: 'Chloe',
    customer_last_name: 'Weightman',
    customer_name: 'Chloe Weightman',
    event_date: '2026-09-24',
    start_time: '18:00:00',
    setup_date: null,
    setup_time: null,
    end_time: '22:00:00',
    end_time_next_day: false,
    customer_id: 'customer-1',
    internal_notes: null,
    balance_due_date: '2026-09-17',
    calendar_event_id: null,
    hold_expiry: null,
    deposit_paid_date: null,
    guest_count: 50,
    event_type: 'Social/Private Quiz Night',
    source: 'phone',
    customer_requests: null,
    contract_note: null,
    special_requirements: null,
    accessibility_needs: null,
    date_tbd: false,
  }

  function mockCancelledBookingUpdate(updateResult: Record<string, unknown> = {}) {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: cancelledBooking,
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    let updatePayload: Record<string, unknown> | null = null
    const updateMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        ...cancelledBooking,
        ...updateResult,
      },
      error: null,
    })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })
    const update = vi.fn((payload: Record<string, unknown>) => {
      updatePayload = payload
      return { eq: updateEq }
    })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update,
        }
      }),
    })

    return { update, getUpdatePayload: () => updatePayload }
  }

  it('createBooking fails closed when customer cannot be resolved', async () => {
    const rpc = vi.fn()

    mockedCreateClient.mockResolvedValue({
      rpc,
    })
    mockedCreateAdminClient.mockReturnValue({ rpc })

    await expect(
      PrivateBookingService.createBooking({
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        event_date: '2026-03-10',
        start_time: '18:00',
        guest_count: 40,
        event_type: 'party',
        source: 'manual',
      })
    ).rejects.toThrow('Private booking must include a linked customer (customer_id or contact_phone)')

    expect(rpc).not.toHaveBeenCalled()
  })

  it.each([
    {
      code: '23514',
      message: 'new row for relation "private_bookings" violates check constraint "chk_email_format"',
      expected: 'The booking could not be saved because the system rejected the email format. If the address is correct, keep it unchanged and report this error.',
      diagnostic: 'Database rejected contact email (chk_email_format)',
    },
    {
      code: '23505',
      message: 'Duplicate customer test.o\'name@example.com',
      expected: 'Failed to create private booking',
      diagnostic: 'Private booking database transaction failed',
    },
  ])('createBooking reports $code without leaking customer data', async ({ code, message, expected, diagnostic }) => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: {
        code,
        message,
        details: 'Failing row contains test.o\'name@example.com and confidential booking notes',
        hint: 'Customer phone +447700900123',
      },
    })
    const from = vi.fn()
    mockedCreateClient.mockResolvedValue({ rpc, from })
    // The transaction function is server-only (BK-105), so it is called through the admin client.
    mockedCreateAdminClient.mockReturnValue({ rpc })

    await expect(PrivateBookingService.createBooking({
      customer_id: 'customer-1',
      customer_first_name: 'Test',
      contact_email: "test.o'name@example.com",
      event_date: '2026-09-15',
      start_time: '18:00',
      deposit_amount: 0,
      deposit_waived: true,
      deposit_waived_reason: 'Test waiver',
    })).rejects.toThrow(expected)

    expect(rpc).toHaveBeenCalledWith('create_private_booking_transaction', expect.objectContaining({
      p_booking_data: expect.objectContaining({ contact_email: "test.o'name@example.com" }),
    }))
    expect(logger.error).toHaveBeenCalledWith('Create private booking transaction error:', {
      error: new Error(diagnostic),
      metadata: { code },
    })
    expect(from).not.toHaveBeenCalled()
    expect(SmsQueueService.queueAndSend).not.toHaveBeenCalled()
  })

  it('createBooking accepts non-UK international numbers', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        customer_id: 'customer-1',
      },
      error: null,
    })

    mockedCreateClient.mockResolvedValue({
      rpc,
    })
    mockedCreateAdminClient.mockReturnValue({ rpc })

    const result = await PrivateBookingService.createBooking({
      customer_first_name: 'Jean',
      customer_last_name: 'Dupont',
      contact_phone: '+33 6 12 34 56 78',
      default_country_code: '33',
      event_date: '2026-03-10',
      start_time: '18:00',
      guest_count: 40,
      event_type: 'party',
      source: 'manual',
    })

    expect(result).toMatchObject({
      id: 'booking-1',
    })
    expect(rpc).toHaveBeenCalledWith(
      'create_private_booking_transaction',
      expect.objectContaining({
        p_booking_data: expect.objectContaining({
          contact_phone: '+33612345678',
        }),
      }),
    )
  })

  // Until 24 October 2026 this asserted that a £0 booking was confirmed as it was made, with no
  // room on it. Under owner decision D24 a hire is confirmed only with a room that fits its
  // guests, so a £0 booking made with no room is a draft and the guest is told nothing yet.
  it('createBooking keeps a zero-deposit booking with no room a draft and sends no confirmation', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-zero',
        customer_id: 'customer-1',
        customer_first_name: 'Jean',
        customer_name: 'Jean Dupont',
        contact_phone: '+33612345678',
        event_date: '2026-03-10',
        event_type: 'party',
      },
      error: null,
    })

    mockedCreateClient.mockResolvedValue({
      rpc,
    })
    mockedCreateAdminClient.mockReturnValue({ rpc })
    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({ success: true })

    const result = await PrivateBookingService.createBooking({
      customer_first_name: 'Jean',
      customer_last_name: 'Dupont',
      contact_phone: '+33 6 12 34 56 78',
      default_country_code: '33',
      event_date: '2026-03-10',
      start_time: '18:00',
      guest_count: 40,
      event_type: 'party',
      source: 'manual',
      deposit_amount: 0,
      // SOP §12: a £0 deposit is only allowed with an explicit GM waiver.
      deposit_waived: true,
      deposit_waived_reason: 'Venue-hosted event — GM waiver',
    })

    expect(result).toMatchObject({ id: 'booking-zero' })
    expect(rpc).toHaveBeenCalledWith(
      'create_private_booking_transaction',
      expect.objectContaining({
        p_booking_data: expect.objectContaining({
          deposit_amount: 0,
          hold_expiry: null,
          status: 'draft',
        }),
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(SmsQueueService.queueAndSend).not.toHaveBeenCalled()
  })

  it('createBooking rejects a £0 deposit without a GM waiver (SOP §12)', async () => {
    const rpc = vi.fn()
    mockedCreateClient.mockResolvedValue({ rpc })

    await expect(
      PrivateBookingService.createBooking({
        customer_first_name: 'Jean',
        customer_last_name: 'Dupont',
        contact_phone: '+33 6 12 34 56 78',
        default_country_code: '33',
        event_date: '2026-03-10',
        start_time: '18:00',
        guest_count: 40,
        event_type: 'party',
        source: 'manual',
        deposit_amount: 0,
      })
    ).rejects.toThrow('A £0 deposit requires a General Manager waiver with a reason')

    expect(rpc).not.toHaveBeenCalled()
  })

  it('createBooking rejects a sub-£250 deposit without a reduction reason (SOP §12)', async () => {
    const rpc = vi.fn()
    mockedCreateClient.mockResolvedValue({ rpc })

    await expect(
      PrivateBookingService.createBooking({
        customer_first_name: 'Jean',
        customer_last_name: 'Dupont',
        contact_phone: '+33 6 12 34 56 78',
        default_country_code: '33',
        event_date: '2026-03-10',
        start_time: '18:00',
        guest_count: 40,
        event_type: 'party',
        source: 'manual',
        deposit_amount: 100,
      })
    ).rejects.toThrow('Reducing the deposit below £250 requires a reason (General Manager discretion)')

    expect(rpc).not.toHaveBeenCalled()
  })

  it('updateBookingItem throws not-found when update affects no rows', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: { booking_id: 'booking-1' },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_booking_items') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn().mockReturnValue({ eq: updateEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.updateBookingItem('item-1', { quantity: 4 })
    ).rejects.toThrow('Item not found')
  })

  it('updateBookingItem saves a renamed description, trimmed', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: { booking_id: 'booking-1', item_type: 'other', description: 'Vegetarian Pizza', quantity: 1, unit_price: 11.67, discount_type: null, discount_value: 0 },
      error: null,
    })
    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: { id: 'item-1' }, error: null })
    const update = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle }) }),
    })
    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_booking_items') throw new Error(`Unexpected table: ${table}`)
        return { select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ single: fetchSingle }) }), update }
      }),
    })

    await PrivateBookingService.updateBookingItem('item-1', { description: '  Vegan Pizza ' }).catch(() => undefined)

    expect(update).toHaveBeenCalledWith({ description: 'Vegan Pizza' })
  })

  it.each([['catering'], ['space'], ['vendor']])('updateBookingItem refuses to rename a %s line, whose printed name comes from its own record', async (itemType) => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: { booking_id: 'booking-1', item_type: itemType, description: 'Burger Buffet', quantity: 60, unit_price: 11, discount_type: null, discount_value: 0 },
      error: null,
    })
    const update = vi.fn()
    mockedCreateClient.mockResolvedValue({
      from: vi.fn(() => ({ select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ single: fetchSingle }) }), update })),
    })

    await expect(
      PrivateBookingService.updateBookingItem('item-1', { description: 'Vegan Buffet' }),
    ).rejects.toThrow('Rooms, catering and suppliers keep the name from their own record')
    expect(update).not.toHaveBeenCalled()
  })

  it('updateBookingItem lets a catering line save its unchanged name with other edits', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: { booking_id: 'booking-1', item_type: 'catering', description: 'Burger Buffet', quantity: 60, unit_price: 11, discount_type: null, discount_value: 0 },
      error: null,
    })
    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: { id: 'item-1' }, error: null })
    const update = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle }) }),
    })
    mockedCreateClient.mockResolvedValue({
      from: vi.fn(() => ({ select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ single: fetchSingle }) }), update })),
    })

    await PrivateBookingService.updateBookingItem('item-1', { description: 'Burger Buffet ', quantity: 61 }).catch(() => undefined)

    expect(update).toHaveBeenCalledWith({ description: 'Burger Buffet', quantity: 61 })
  })

  it('applyBookingDiscount refuses a reason too long for the contract', async () => {
    const from = vi.fn()
    mockedCreateClient.mockResolvedValue({ from })

    await expect(
      PrivateBookingService.applyBookingDiscount('booking-1', { discount_type: 'fixed', discount_amount: 10, discount_reason: 'x'.repeat(201) }),
    ).rejects.toThrow('Reason for discount must be 200 characters or fewer')
    expect(from).not.toHaveBeenCalled()
  })

  it.each([
    [{ description: '   ' }, 'Description cannot be empty'],
    [{ description: 'x'.repeat(201) }, 'Description must be 200 characters or fewer'],
    [{ quantity: 0 }, 'Quantity must be greater than 0'],
    [{ quantity: Number.NaN }, 'Quantity must be greater than 0'],
    [{ unit_price: -1 }, 'Unit price cannot be negative'],
    [{ unit_price: Number.NaN }, 'Unit price cannot be negative'],
    [{ discount_value: Number.NaN }, 'Discount must be a number'],
  ])('updateBookingItem refuses %o before touching the database', async (data, message) => {
    const from = vi.fn()
    mockedCreateClient.mockResolvedValue({ from })

    await expect(PrivateBookingService.updateBookingItem('item-1', data)).rejects.toThrow(message)
    expect(from).not.toHaveBeenCalled()
  })

  it('deleteBookingItem throws not-found when delete affects no rows', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: { booking_id: 'booking-1' },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const deleteMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const deleteSelect = vi.fn().mockReturnValue({ maybeSingle: deleteMaybeSingle })
    const deleteEq = vi.fn().mockReturnValue({ select: deleteSelect })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_booking_items') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          delete: vi.fn().mockReturnValue({ eq: deleteEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.deleteBookingItem('item-1')
    ).rejects.toThrow('Item not found')
  })

  // applyBookingDiscount caps a fixed discount against the customer-payable
  // total. That total is now summed from private_booking_items, because
  // private_bookings.total_amount is 0.00 on every production booking and the
  // cap was therefore never applying.
  it('applyBookingDiscount throws not-found when update affects no rows', async () => {
    const fetchMaybeSingle = vi.fn().mockResolvedValue({
      data: { total_amount: 200 },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ maybeSingle: fetchMaybeSingle })
    const fetchSelect = vi.fn().mockReturnValue({ eq: fetchEq })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table === 'private_booking_items') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ data: [{ line_total: 200 }], error: null }),
            }),
          }
        }

        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: fetchSelect,
          update: vi.fn().mockReturnValue({ eq: updateEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.applyBookingDiscount('booking-1', {
        discount_type: 'fixed',
        discount_amount: 50,
        discount_reason: 'Manager adjustment',
      })
    ).rejects.toThrow('Booking not found')
  })

  it('cancelBooking stops when the guarded cancellation write changes no row (already cancelled)', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        status: 'confirmed',
        event_date: '2026-02-20',
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        contact_phone: null,
        calendar_event_id: null,
        customer_id: null,
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const cancelMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const cancelSelect = vi.fn().mockReturnValue({ maybeSingle: cancelMaybeSingle })
    const cancelEq = vi.fn().mockReturnValue({ select: cancelSelect, not: vi.fn().mockReturnValue({ select: cancelSelect }) })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn().mockReturnValue({ eq: cancelEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.cancelBooking('booking-1', 'Customer requested')
    ).rejects.toThrow('already been cancelled')
  })

  it('expireBooking throws not-found when expiry update affects no rows', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        status: 'draft',
        event_date: '2026-02-20',
        customer_first_name: 'Alex',
        customer_name: 'Alex Smith',
        contact_phone: null,
        calendar_event_id: null,
        customer_id: null,
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const expireMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const expireSelect = vi.fn().mockReturnValue({ maybeSingle: expireMaybeSingle })
    const expireEq = vi.fn().mockReturnValue({ select: expireSelect })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn().mockReturnValue({ eq: expireEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.expireBooking('booking-1', { sendNotification: false })
    ).rejects.toThrow('Booking not found')
  })

  it('reinstating a cancelled booking clears the cancellation record', async () => {
    // Reinstatement is cancelled -> draft -> confirmed (ALLOWED_TRANSITIONS
    // forbids the direct hop), so the clearing has to happen on the first hop.
    // It used to move only the status and leave cancelled_at behind, and three
    // live confirmed bookings ended up carrying a months-old cancellation date,
    // which blocked invoicing because the invoice guard read the timestamp
    // rather than the status.
    const cancelledBooking = {
      status: 'cancelled',
      contact_phone: null,
      customer_first_name: 'Alex',
      customer_last_name: 'Smith',
      customer_name: 'Alex Smith',
      event_date: '2026-03-10',
      start_time: '18:00',
      setup_date: null,
      setup_time: null,
      end_time: null,
      end_time_next_day: false,
      customer_id: null,
      internal_notes: null,
      balance_due_date: null,
      calendar_event_id: null,
      hold_expiry: null,
      deposit_paid_date: null,
      cancelled_at: '2026-02-16T11:11:23.573Z',
      cancellation_reason: 'Cancelled via edit form',
      refund_due_amount: 237.5,
      refund_due_by: '2026-03-02',
      deposit_refund_status: 'refund_due',
    }

    const fetchSingle = vi.fn().mockResolvedValue({ data: cancelledBooking, error: null })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    let written: Record<string, unknown> | null = null
    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: { id: 'booking-1' }, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }
        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn((payload: Record<string, unknown>) => {
            written = payload
            return { eq: updateEq }
          }),
        }
      }),
    })

    await PrivateBookingService.updateBooking('booking-1', { status: 'draft' })

    expect(written).not.toBeNull()
    expect(written!.status).toBe('draft')
    expect(written!.cancelled_at).toBeNull()
    expect(written!.cancellation_reason).toBeNull()
    // The refund the cancellation promised goes with it (bookings review 19 December 2026).
    expect(written!.refund_due_amount).toBeNull()
    expect(written!.refund_due_by).toBeNull()
    expect(written!.deposit_refund_status).toBeNull()
  })

  it('updateBooking throws not-found when booking update affects no rows', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        status: 'draft',
        contact_phone: null,
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        event_date: '2026-03-10',
        start_time: '18:00',
        setup_date: null,
        setup_time: null,
        end_time: null,
        end_time_next_day: false,
        customer_id: null,
        internal_notes: null,
        balance_due_date: null,
        calendar_event_id: null,
        hold_expiry: null,
        deposit_paid_date: null,
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn().mockReturnValue({ eq: updateEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.updateBooking('booking-1', {})
    ).rejects.toThrow('Booking not found')
  })

  it('updateBooking does not write date_tbd when the column is unavailable', async () => {
    const missingDateTbdError = {
      code: 'PGRST204',
      message: "Could not find the 'date_tbd' column of 'private_bookings' in the schema cache",
    }
    const legacyBooking = {
      status: 'draft',
      contact_phone: null,
      customer_first_name: 'Alex',
      customer_last_name: 'Smith',
      customer_name: 'Alex Smith',
      event_date: '2026-03-10',
      start_time: '18:00',
      setup_date: null,
      setup_time: null,
      end_time: null,
      end_time_next_day: false,
      customer_id: null,
      internal_notes: null,
      balance_due_date: null,
      calendar_event_id: null,
      hold_expiry: null,
      deposit_paid_date: null,
    }

    const modernSingle = vi.fn().mockResolvedValue({
      data: null,
      error: missingDateTbdError,
    })
    const legacySingle = vi.fn().mockResolvedValue({
      data: legacyBooking,
      error: null,
    })
    const selectCalls: string[] = []
    const fetchSelect = vi.fn((columns: string) => {
      selectCalls.push(columns)
      return {
        eq: vi.fn().mockReturnValue({
          single: columns.includes('date_tbd') ? modernSingle : legacySingle,
        }),
      }
    })

    let updatePayload: Record<string, unknown> | null = null
    const updateMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        ...legacyBooking,
        customer_first_name: 'Alex',
        customer_last_name: 'Jones',
        customer_name: 'Alex Jones',
      },
      error: null,
    })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })
    const update = vi.fn((payload: Record<string, unknown>) => {
      updatePayload = payload
      return { eq: updateEq }
    })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: fetchSelect,
          update,
        }
      }),
    })

    const result = await PrivateBookingService.updateBooking('booking-1', {
      customer_first_name: 'Alex',
      customer_last_name: 'Jones',
      date_tbd: false,
    })

    expect(result.customer_name).toBe('Alex Jones')
    expect(selectCalls).toHaveLength(2)
    expect(selectCalls[0]).toContain('date_tbd')
    expect(selectCalls[1]).not.toContain('date_tbd')
    expect(updatePayload).not.toHaveProperty('date_tbd')
    expect(update).toHaveBeenCalledTimes(1)
  })

  // Bookings review, 19 December 2026: a PayPal order made for the old deposit stayed on the booking,
  // and the sweep could capture it at the old figure.
  it('updateBooking clears the PayPal order when the deposit amount changes', async () => {
    const booking = {
      status: 'draft',
      contact_phone: null,
      customer_first_name: 'Alex',
      customer_last_name: 'Smith',
      customer_name: 'Alex Smith',
      event_date: '2026-03-10',
      start_time: '18:00',
      setup_date: null,
      setup_time: null,
      end_time: null,
      end_time_next_day: false,
      customer_id: null,
      internal_notes: null,
      balance_due_date: null,
      calendar_event_id: null,
      hold_expiry: null,
      deposit_paid_date: null,
      deposit_amount: 250,
      date_tbd: false,
    }
    let updatePayload: Record<string, unknown> | null = null
    const update = vi.fn((payload: Record<string, unknown>) => {
      updatePayload = payload
      return {
        eq: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: { ...booking, deposit_amount: 300 }, error: null }) }),
        }),
      }
    })
    mockedCreateClient.mockResolvedValue({
      from: vi.fn(() => ({
        select: vi.fn(() => ({ eq: vi.fn().mockReturnValue({ single: vi.fn().mockResolvedValue({ data: booking, error: null }) }) })),
        update,
      })),
    })

    await PrivateBookingService.updateBooking('booking-1', { deposit_amount: 300 })

    expect(updatePayload).toMatchObject({ deposit_amount: 300, paypal_deposit_order_id: null })
  })

  it('updateBooking allows contact email corrections on cancelled bookings', async () => {
    const { update, getUpdatePayload } = mockCancelledBookingUpdate({
      contact_email: 'mandy@ukacc2000.co.uk',
    })

    const result = await PrivateBookingService.updateBooking('booking-1', {
      customer_first_name: 'Chloe',
      customer_last_name: 'Weightman',
      customer_id: 'customer-1',
      contact_phone: '+447788379576',
      contact_email: 'mandy@ukacc2000.co.uk',
      default_country_code: '44',
      event_date: '2026-09-24',
      start_time: '18:00',
      end_time: '22:00',
      setup_date: '',
      setup_time: '',
      guest_count: 50,
      event_type: 'Social/Private Quiz Night',
      source: 'phone',
      status: 'cancelled',
      internal_notes: '',
      contract_note: '',
      customer_requests: '',
      special_requirements: '',
      accessibility_needs: '',
      date_tbd: false,
    })

    expect(result.contact_email).toBe('mandy@ukacc2000.co.uk')
    expect(getUpdatePayload()).toMatchObject({
      contact_email: 'mandy@ukacc2000.co.uk',
      status: 'cancelled',
    })
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('updateBooking still blocks event detail edits on cancelled bookings', async () => {
    const { update } = mockCancelledBookingUpdate()

    await expect(
      PrivateBookingService.updateBooking('booking-1', {
        event_type: 'Changed event type',
        status: 'cancelled',
      })
    ).rejects.toThrow('Cannot edit a cancelled booking. Only status changes are allowed.')

    expect(update).not.toHaveBeenCalled()
  })

  it('recordDeposit is idempotent when booking update affects no rows', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        event_date: '2026-02-20',
        start_time: '18:00',
        end_time: '22:00',
        end_time_next_day: false,
        contact_phone: null,
        customer_id: null,
        calendar_event_id: null,
        status: 'draft',
        guest_count: 30,
        event_type: 'party',
        deposit_paid_date: null,
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateIs = vi.fn().mockReturnValue({ select: updateSelect })
    const updateEq = vi.fn().mockReturnValue({ is: updateIs })
    const viewMaybeSingle = vi.fn().mockResolvedValue({ data: { calculated_total: 100 }, error: null })
    const viewEq = vi.fn().mockReturnValue({ maybeSingle: viewMaybeSingle })
    const viewSelect = vi.fn().mockReturnValue({ eq: viewEq })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table === 'private_bookings_with_details') {
          return { select: viewSelect }
        }
        if (table === 'private_bookings') {
          return {
            select: vi.fn().mockReturnValue({ eq: fetchEq }),
            update: vi.fn().mockReturnValue({ eq: updateEq }),
          }
        }

        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    await expect(
      PrivateBookingService.recordDeposit('booking-1', 100, 'card')
    ).resolves.toEqual({ success: true, alreadyRecorded: true })
  })

  // recordFinalPayment was removed in "a paid flag with no payment behind it".
  // It stamped final_payment_date with a direct UPDATE and no payment row
  // behind it, which is exactly how two live bookings came to read "paid in
  // full" while owing money. Settlement is now decided inside the
  // record_balance_payment RPC under a FOR UPDATE lock, so the zero-row
  // idempotency this test guarded no longer has a code path to guard.
  // The replacement guarantees are covered by
  // src/services/private-bookings/final-payment-stamp.test.ts, which asserts
  // the RPC is used and that nothing in src/ writes final_payment_date directly.
  it('updateVenueSpace throws not-found when update affects no rows', async () => {
    const fetchMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'space-1',
        name: 'Main Hall',
        capacity_seated: 40,
        capacity_standing: 60,
        rate_per_hour: 100,
        description: null,
        active: true
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ maybeSingle: fetchMaybeSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'venue_spaces') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn().mockReturnValue({ eq: updateEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.updateVenueSpace(
        'space-1',
        {
          name: 'Main Hall',
          capacity: 50,
          capacity_standing: 70,
          hire_cost: 120,
          description: 'Updated',
          is_active: true
        },
        'user-1',
        'ops@example.com'
      )
    ).rejects.toThrow('Venue space not found')
  })

  it('updateCateringPackage throws not-found when update affects no rows', async () => {
    const fetchMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'pkg-1',
        name: 'Buffet',
        package_type: 'food',
        cost_per_head: 25,
        pricing_model: 'per_head',
        minimum_guests: 10,
        description: null,
        dietary_notes: null,
        active: true
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ maybeSingle: fetchMaybeSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'catering_packages') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn().mockReturnValue({ eq: updateEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.updateCateringPackage(
        'pkg-1',
        {
          name: 'Buffet',
          serving_style: 'buffet',
          category: 'food',
          per_head_cost: 30,
          pricing_model: 'per_head',
          minimum_order: 10,
          summary: 'Updated',
          includes: 'Vegan options',
          is_active: true
        },
        'user-1',
        'ops@example.com'
      )
    ).rejects.toThrow('Catering package not found')
  })

  it('updateVendor throws not-found when update affects no rows', async () => {
    const fetchMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'vendor-1',
        name: 'DJ One',
        service_type: 'dj',
        contact_name: null,
        contact_phone: null,
        contact_email: null,
        website: null,
        typical_rate: null,
        preferred: false,
        active: true
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ maybeSingle: fetchMaybeSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'vendors') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update: vi.fn().mockReturnValue({ eq: updateEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.updateVendor(
        'vendor-1',
        {
          name: 'DJ One',
          vendor_type: 'dj',
          is_preferred: false,
          is_active: true
        },
        'user-1',
        'ops@example.com'
      )
    ).rejects.toThrow('Vendor not found')
  })

  it('deleteVenueSpace throws not-found when delete affects no rows', async () => {
    const fetchMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'space-1', name: 'Main Hall', capacity_seated: 40, capacity_standing: 60, rate_per_hour: 100, description: null, active: true },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ maybeSingle: fetchMaybeSingle })

    const deleteMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const deleteSelect = vi.fn().mockReturnValue({ maybeSingle: deleteMaybeSingle })
    const deleteEq = vi.fn().mockReturnValue({ select: deleteSelect })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'venue_spaces') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          delete: vi.fn().mockReturnValue({ eq: deleteEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.deleteVenueSpace('space-1', 'user-1', 'ops@example.com')
    ).rejects.toThrow('Venue space not found')
  })

  it('deleteCateringPackage throws not-found when delete affects no rows', async () => {
    const fetchMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'pkg-1', name: 'Buffet', package_type: 'food', cost_per_head: 25, pricing_model: 'per_head', minimum_guests: 10, description: null, dietary_notes: null, active: true },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ maybeSingle: fetchMaybeSingle })

    const deleteMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const deleteSelect = vi.fn().mockReturnValue({ maybeSingle: deleteMaybeSingle })
    const deleteEq = vi.fn().mockReturnValue({ select: deleteSelect })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'catering_packages') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          delete: vi.fn().mockReturnValue({ eq: deleteEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.deleteCateringPackage('pkg-1', 'user-1', 'ops@example.com')
    ).rejects.toThrow('Catering package not found')
  })

  it('deleteVendor throws not-found when delete affects no rows', async () => {
    const fetchMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'vendor-1', name: 'DJ One', service_type: 'dj', contact_name: null, contact_phone: null, contact_email: null, website: null, typical_rate: null, preferred: false, active: true },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ maybeSingle: fetchMaybeSingle })

    const deleteMaybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const deleteSelect = vi.fn().mockReturnValue({ maybeSingle: deleteMaybeSingle })
    const deleteEq = vi.fn().mockReturnValue({ select: deleteSelect })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'vendors') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          delete: vi.fn().mockReturnValue({ eq: deleteEq }),
        }
      }),
    })

    await expect(
      PrivateBookingService.deleteVendor('vendor-1', 'user-1', 'ops@example.com')
    ).rejects.toThrow('Vendor not found')
  })

  it('updateBooking fails closed when completed SMS duplicate-check lookup errors', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        status: 'confirmed',
        contact_phone: '+447700900123',
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        event_date: '2026-03-10',
        start_time: '18:00',
        setup_date: null,
        setup_time: null,
        end_time: null,
        end_time_next_day: false,
        customer_id: 'customer-1',
        internal_notes: null,
        balance_due_date: null,
        calendar_event_id: null,
        hold_expiry: null,
        deposit_paid_date: null,
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        status: 'completed',
        contact_phone: '+447700900123',
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        event_date: '2026-03-10',
        start_time: '18:00',
        setup_date: null,
        setup_time: null,
        end_time: null,
        end_time_next_day: false,
        customer_id: 'customer-1',
        internal_notes: null,
        balance_due_date: null,
        calendar_event_id: null,
        hold_expiry: null,
        deposit_paid_date: null,
      },
      error: null,
    })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })
    const update = vi.fn().mockReturnValue({ eq: updateEq })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update,
        }
      }),
    })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_booking_sms_queue') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                in: vi.fn().mockResolvedValue({
                  count: null,
                  error: { message: 'duplicate check unavailable' },
                }),
              }),
            }),
          }),
        }
      }),
    })

    await expect(
      PrivateBookingService.updateBooking('booking-1', { status: 'completed' })
    ).rejects.toThrow('Failed completed-booking SMS duplicate safety check')

    expect(update).not.toHaveBeenCalled()
    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls.length).toBe(0)
  })

  describe('deletePrivateBooking delete gate (SOP §8)', () => {
    let smsGateOr: Mock

    function mockDeleteSupabase(opts: {
      booking?: Partial<{
        status: string
        deposit_paid_date: string | null
        contract_version: number | null
        calendar_event_id: string | null
      }>
      paymentsCount?: number
      documentsCount?: number
      emailsCount?: number
      smsCount?: number
      gateError?: { message: string } | null
      deleteResult?: { data: unknown; error: { message: string } | null }
    }) {
      // Auth client: status/deposit/contract pre-check, calendar lookup, delete.
      const bookingRow = {
        status: 'draft',
        deposit_paid_date: null,
        contract_version: 0,
        calendar_event_id: null,
        ...(opts.booking ?? {}),
      }
      const detailsSingle = vi.fn().mockResolvedValue({ data: bookingRow, error: null })
      const detailsEq = vi.fn().mockReturnValue({ single: detailsSingle })

      const deleteMaybeSingle = vi.fn().mockResolvedValue(
        opts.deleteResult ?? { data: { id: 'booking-1' }, error: null },
      )
      const deleteSelect = vi.fn().mockReturnValue({ maybeSingle: deleteMaybeSingle })
      const deleteEq = vi.fn().mockReturnValue({ select: deleteSelect })

      mockedCreateClient.mockResolvedValue({
        from: vi.fn((table: string) => {
          if (table === 'private_bookings') {
            return {
              select: vi.fn().mockReturnValue({ eq: detailsEq }),
              delete: vi.fn().mockReturnValue({ eq: deleteEq }),
            }
          }
          throw new Error(`Unexpected table: ${table}`)
        }),
      })

      // Admin client: the four count-based gate queries
      // (select('id', { count: 'exact', head: true })).
      const countResult = (count: number) => ({
        count,
        error: opts.gateError ?? null,
      })
      smsGateOr = vi.fn().mockResolvedValue(countResult(opts.smsCount ?? 0))

      mockedCreateAdminClient.mockReturnValue({
        from: vi.fn((table: string) => {
          if (table === 'private_booking_payments') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue(countResult(opts.paymentsCount ?? 0)),
              }),
            }
          }
          if (table === 'private_booking_documents') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue(countResult(opts.documentsCount ?? 0)),
              }),
            }
          }
          if (table === 'email_messages') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  neq: vi.fn().mockResolvedValue(countResult(opts.emailsCount ?? 0)),
                }),
              }),
            }
          }
          if (table === 'private_booking_sms_queue') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({ or: smsGateOr }),
              }),
            }
          }
          throw new Error(`Unexpected table: ${table}`)
        }),
      })
    }

    it('throws when a sent SMS exists', async () => {
      mockDeleteSupabase({ smsCount: 1 })

      await expect(PrivateBookingService.deletePrivateBooking('booking-x')).rejects.toThrow(
        "Cannot delete booking: the customer has received SMS message(s). Use Cancel instead so they're notified.",
      )
    })

    it('throws when approved + future-scheduled exists', async () => {
      mockDeleteSupabase({ smsCount: 1 })

      await expect(PrivateBookingService.deletePrivateBooking('booking-z')).rejects.toThrow(
        /Cannot delete booking/,
      )
      // The gate delegates sent/future-approved filtering to PostgREST.
      expect(smsGateOr).toHaveBeenCalledWith(
        'status.eq.sent,and(status.eq.approved,scheduled_for.gt.now())',
      )
    })

    it('throws when multiple blocking rows exist and includes count in error', async () => {
      mockDeleteSupabase({ smsCount: 2 })

      await expect(PrivateBookingService.deletePrivateBooking('booking-multi')).rejects.toThrow(
        /SMS message\(s\)/,
      )
    })

    it('throws when a deposit has been paid', async () => {
      mockDeleteSupabase({ booking: { deposit_paid_date: '2026-01-10T00:00:00.000Z' } })

      await expect(PrivateBookingService.deletePrivateBooking('booking-dep')).rejects.toThrow(
        'Cannot delete booking: a deposit has been paid. Use Cancel instead.',
      )
    })

    it('throws when a contract has been generated', async () => {
      mockDeleteSupabase({ booking: { contract_version: 2 } })

      await expect(PrivateBookingService.deletePrivateBooking('booking-contract')).rejects.toThrow(
        'Cannot delete booking: a contract has been generated. Use Cancel instead.',
      )
    })

    it('throws when payments have been recorded', async () => {
      mockDeleteSupabase({ paymentsCount: 1 })

      await expect(PrivateBookingService.deletePrivateBooking('booking-pay')).rejects.toThrow(
        'Cannot delete booking: payments have been recorded. Use Cancel instead.',
      )
    })

    it('throws when a document has been generated', async () => {
      mockDeleteSupabase({ documentsCount: 1 })

      await expect(PrivateBookingService.deletePrivateBooking('booking-doc')).rejects.toThrow(
        'Cannot delete booking: a contract or document has been generated. Use Cancel instead.',
      )
    })

    it('throws when the customer has been sent an outbound email', async () => {
      mockDeleteSupabase({ emailsCount: 1 })

      await expect(PrivateBookingService.deletePrivateBooking('booking-email')).rejects.toThrow(
        'Cannot delete booking: the customer has been emailed. Use Cancel instead.',
      )
    })

    it('does not exempt cancelled bookings from the gate', async () => {
      mockDeleteSupabase({ booking: { status: 'cancelled' }, smsCount: 1 })

      await expect(PrivateBookingService.deletePrivateBooking('booking-cancelled')).rejects.toThrow(
        /Cannot delete booking/,
      )
    })

    it('allows delete when only pending/cancelled/failed queue rows exist', async () => {
      // All gate counts are zero: no payments, documents, outbound emails, or
      // sent/future-approved SMS. Non-blocking queue rows are excluded by the
      // PostgREST .or filter, so the gate count is 0 on the happy path.
      mockDeleteSupabase({})

      await expect(
        PrivateBookingService.deletePrivateBooking('booking-y'),
      ).resolves.toEqual({ deletedBooking: { id: 'booking-1' } })
    })

    it('throws a friendly error when the gate query itself fails', async () => {
      mockDeleteSupabase({
        gateError: { message: 'PostgREST exploded' },
      })

      await expect(PrivateBookingService.deletePrivateBooking('booking-err')).rejects.toThrow(
        /Failed to verify delete eligibility/,
      )
    })
  })

  it('updateBooking skips completed SMS when a completed duplicate already exists', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        status: 'confirmed',
        contact_phone: '+447700900123',
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        event_date: '2026-03-10',
        start_time: '18:00',
        setup_date: null,
        setup_time: null,
        end_time: null,
        end_time_next_day: false,
        customer_id: 'customer-1',
        internal_notes: null,
        balance_due_date: null,
        calendar_event_id: null,
        hold_expiry: null,
        deposit_paid_date: null,
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    const updateMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        status: 'completed',
        contact_phone: '+447700900123',
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        event_date: '2026-03-10',
        start_time: '18:00',
        setup_date: null,
        setup_time: null,
        end_time: null,
        end_time_next_day: false,
        customer_id: 'customer-1',
        internal_notes: null,
        balance_due_date: null,
        calendar_event_id: null,
        hold_expiry: null,
        deposit_paid_date: null,
      },
      error: null,
    })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect })
    const update = vi.fn().mockReturnValue({ eq: updateEq })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_bookings') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({ eq: fetchEq }),
          update,
        }
      }),
    })

    mockedCreateAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table !== 'private_booking_sms_queue') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                in: vi.fn().mockResolvedValue({
                  count: 1,
                  error: null,
                }),
              }),
            }),
          }),
        }
      }),
    })

    const result = await PrivateBookingService.updateBooking('booking-1', { status: 'completed' })

    expect(update).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('completed')
    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls.length).toBe(0)
  })
})
