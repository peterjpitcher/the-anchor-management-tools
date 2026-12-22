import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

// Confirming needs a room that fits the guests and a contract sent (owner decisions D24 and
// D25). This file is about something else, so every booking here passes those checks; they are
// tested in tests/services/privateHireReadiness.test.ts.
vi.mock('@/services/private-bookings/readiness', async (importOriginal) =>
  (await import('../helpers/readyHire')).readyHireReadiness(importOriginal))

// The diary is clear here: this file is about something else (the clash checks fail closed and are
// tested in tests/services/privateHireNightClashes.test.ts).
vi.mock('@/services/private-bookings/conflicts', async (importOriginal) =>
  (await import('../helpers/clearDiary')).clearDiaryConflicts(importOriginal))
vi.mock('@/services/private-bookings/night-clashes', async (importOriginal) =>
  (await import('../helpers/clearDiary')).clearDiaryNight(importOriginal))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  // finalizeDepositPayment fire-and-forgets logAuditEvent(...).catch(...) for
  // the SOP §11 compliance flag, so the mock must return a promise.
  logAuditEvent: vi.fn(() => Promise.resolve()),
}))

vi.mock('@/services/sms-queue', () => ({
  SmsQueueService: {
    queueAndSend: vi.fn(),
  },
}))

// What each action reports about its message is under test here, not the channel. Every private
// booking message goes email first now (owner decision D16, 26 October 2026); that choice is tested
// in tests/lib/privateBookingMessenger.test.ts, so here the messenger hands each one to the queue.
vi.mock('@/lib/private-bookings/messenger', async () => {
  const { SmsQueueService } = await import('@/services/sms-queue')
  return {
    sendPrivateBookingMessage: vi.fn((input: { sms: Parameters<typeof SmsQueueService.queueAndSend>[0] }) =>
      SmsQueueService.queueAndSend(input.sms)),
  }
})

vi.mock('@/lib/google-calendar', () => ({
  syncCalendarEvent: vi.fn(),
  deleteCalendarEvent: vi.fn(),
  isCalendarConfigured: vi.fn(() => false),
}))

vi.mock('@/services/private-bookings/financial', () => ({
  getPrivateBookingCancellationOutcome: vi.fn(),
}))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/app/actions/audit'
import { SmsQueueService } from '@/services/sms-queue'
import { PrivateBookingService } from '@/services/private-bookings'
import { getPrivateBookingCancellationOutcome } from '@/services/private-bookings/financial'
import {
  setupReminderMessage,
  depositReceivedMessage,
  finalPaymentMessage,
  bookingCancelledHoldMessage,
  bookingCancelledRefundableMessage,
  bookingCancelledRetentionMessage,
  bookingCancelledReviewPendingMessage,
  bookingCancelledManualReviewMessage,
} from '@/lib/private-bookings/messages'

const mockedCreateClient = createClient as unknown as Mock
const mockedGetCancellationOutcome = getPrivateBookingCancellationOutcome as unknown as Mock

function mockCancelBookingSupabase(status = 'confirmed', options: { onlyFirstWriteLands?: boolean } = {}): Mock {
  const fetchSingle = vi.fn().mockResolvedValue({
    data: {
      id: 'booking-1',
      status,
      event_date: '2026-02-20',
      customer_first_name: 'Alex',
      customer_last_name: 'Smith',
      customer_name: 'Alex Smith',
      contact_phone: '+447700900123',
      calendar_event_id: null,
      customer_id: null,
    },
    error: null,
  })
  const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })
  const fetchSelect = vi.fn().mockReturnValue({ eq: fetchEq })

  // onlyFirstWriteLands: the status guard on the write lets one cancel through; a second one that
  // read the booking before the first landed changes no row.
  const cancelMaybeSingle = options.onlyFirstWriteLands
    ? vi.fn()
        .mockResolvedValueOnce({ data: { id: 'booking-1' }, error: null })
        .mockResolvedValue({ data: null, error: null })
    : vi.fn().mockResolvedValue({ data: { id: 'booking-1' }, error: null })
  const cancelSelect = vi.fn().mockReturnValue({ maybeSingle: cancelMaybeSingle })
  const cancelNot = vi.fn().mockReturnValue({ select: cancelSelect })
  const cancelEq = vi.fn().mockReturnValue({ select: cancelSelect, not: cancelNot })
  const update = vi.fn().mockReturnValue({ eq: cancelEq })

  mockedCreateClient.mockResolvedValue({
    from: vi.fn((table: string) => {
      if (table !== 'private_bookings') {
        throw new Error(`Unexpected table: ${table}`)
      }
      return { select: fetchSelect, update }
    }),
  })

  return update
}

describe('PrivateBookingService SMS side-effect meta', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('updateBooking aborts additional SMS side-effects after a fatal logging_failed safety signal', async () => {
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        status: 'draft',
        contact_phone: '+447700900123',
        customer_first_name: 'Alex',
        customer_last_name: 'Smith',
        customer_name: 'Alex Smith',
        event_date: '2026-03-10',
        start_time: '18:00',
        setup_date: null,
        setup_time: null,
        end_time: '22:00',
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
    const fetchSelect = vi.fn().mockReturnValue({ eq: fetchEq })

    const updateMaybeSingle = vi.fn().mockResolvedValue({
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
        setup_time: '10:00',
        end_time: '22:00',
        end_time_next_day: false,
        customer_id: null,
        internal_notes: null,
        balance_due_date: null,
        calendar_event_id: null,
        hold_expiry: null,
        deposit_paid_date: null,
        event_type: 'party',
      },
      error: null,
    })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateEq = vi.fn().mockReturnValue({ select: updateSelect, not: vi.fn().mockReturnValue({ select: updateSelect }) })
    const update = vi.fn().mockReturnValue({ eq: updateEq })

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

    // Confirming reads the deposit confirmation first (owner decision, 11 September 2026). This
    // booking owes no deposit, so it is not waiting on one.
    ;(createAdminClient as unknown as Mock).mockReturnValue({
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: { deposit_confirmed_at: null, deposit_waived: false }, error: null }),
      })),
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-setup-1',
      sent: true,
      code: 'logging_failed',
      logFailure: true,
    })

    const result: any = await PrivateBookingService.updateBooking(
      'booking-1',
      { status: 'confirmed', setup_time: '10:00' },
      'user-1'
    )

    expect(SmsQueueService.queueAndSend).toHaveBeenCalledTimes(1)
    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'setup_reminder',
        template_key: 'private_booking_setup_reminder',
        message_body: setupReminderMessage({
          customerFirstName: 'Alex',
          eventDate: '10 March 2026',
        }),
      })
    )

    expect(result?.smsSideEffects).toEqual([
      expect.objectContaining({
        triggerType: 'setup_reminder',
        templateKey: 'private_booking_setup_reminder',
        queueId: 'queue-setup-1',
        sent: true,
        code: 'logging_failed',
        logFailure: true,
      }),
    ])
  })

  it('recordDeposit returns smsSideEffects when queueAndSend reports logging_failed', async () => {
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
        contact_phone: '+447700900123',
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
    const fetchSelect = vi.fn().mockReturnValue({ eq: fetchEq })

    const updateMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'booking-1' },
      error: null,
    })
    const updateSelect = vi.fn().mockReturnValue({ maybeSingle: updateMaybeSingle })
    const updateIs = vi.fn().mockReturnValue({ select: updateSelect })
    const updateEq = vi.fn().mockReturnValue({ is: updateIs })
    const update = vi.fn().mockReturnValue({ eq: updateEq })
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
            select: fetchSelect,
            update,
          }
        }

        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-1',
      sent: true,
      code: 'logging_failed',
      logFailure: true,
    })

    const result = await PrivateBookingService.recordDeposit('booking-1', 100, 'card', 'user-1')

    expect(result).toMatchObject({ success: true })
    expect((result as any).smsSideEffects).toEqual([
      expect.objectContaining({
        triggerType: 'deposit_received',
        templateKey: 'private_booking_deposit_received',
        queueId: 'queue-1',
        sent: true,
        code: 'logging_failed',
        logFailure: true,
      }),
    ])
    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'deposit_received',
        template_key: 'private_booking_deposit_received',
        message_body: depositReceivedMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
        }),
      })
    )
    // SOP §11: deposit landed before the contract was sent — compliance flag.
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        additional_info: expect.objectContaining({
          action: 'compliance_flag',
          flag: 'payment_received_before_contract_sent',
        }),
      })
    )
  })

  it('recordBalancePayment surfaces an SMS failure rather than swallowing it', async () => {
    // The payment itself succeeded, so the caller must still see success:true.
    // The SMS failure has to travel back as data: silently dropping it once
    // left staff believing a customer had been told when they had not.
    const fetchSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'booking-1',
        customer_first_name: 'Test',
        customer_last_name: 'Customer',
        customer_name: 'Test Customer',
        event_date: '2026-02-01',
        start_time: '18:00',
        end_time: '22:00',
        end_time_next_day: false,
        contact_phone: '+447700900123',
        contact_email: null,
        customer_id: null,
        calendar_event_id: null,
        status: 'confirmed',
        guest_count: 30,
        event_type: 'party',
        deposit_paid_date: '2026-01-10T12:00:00.000Z',
        deposit_amount: 100,
        total_amount: 0,
        date_tbd: false,
        internal_notes: null,
      },
      error: null,
    })
    const fetchEq = vi.fn().mockReturnValue({ single: fetchSingle })

    // The customer-payable total comes from the view, because stored item
    // prices are net and the customer was quoted gross.
    const viewMaybeSingle = vi.fn().mockResolvedValue({
      data: { calculated_total: 500, gross_total: 600 },
      error: null,
    })
    const viewEq = vi.fn().mockReturnValue({ maybeSingle: viewMaybeSingle })

    mockedCreateClient.mockResolvedValue({
      from: vi.fn((table: string) => {
        if (table === 'private_bookings') {
          return { select: vi.fn().mockReturnValue({ eq: fetchEq }) }
        }
        if (table === 'private_bookings_with_details') {
          return { select: vi.fn().mockReturnValue({ eq: viewEq }) }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
      // Settlement is decided inside the RPC now, never by the service
      // stamping final_payment_date itself.
      rpc: vi.fn().mockResolvedValue({ data: { is_fully_paid: true }, error: null }),
    })

    // record_balance_payment runs on the service role client, because
    // `authenticated` no longer holds EXECUTE on it.
    ;(createAdminClient as unknown as Mock).mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ data: { is_fully_paid: true }, error: null }),
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      error: 'SMS blocked by idempotency safety guard',
      code: 'idempotency_conflict',
      logFailure: false,
    })

    const result = await PrivateBookingService.recordBalancePayment(
      'booking-1',
      600,
      'bank_transfer',
      'user-1',
    )

    expect(result).toMatchObject({ success: true })
    expect((result as any).smsSideEffects).toEqual([
      expect.objectContaining({
        triggerType: 'final_payment_received',
        templateKey: 'private_booking_final_payment',
        sent: false,
        code: 'idempotency_conflict',
        logFailure: false,
        error: 'SMS blocked by idempotency safety guard',
      }),
    ])
  })

  it('a double cancel sends the cancellation message once and refuses the second', async () => {
    const update = mockCancelBookingSupabase('confirmed', { onlyFirstWriteLands: true })
    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'no_money',
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 0,
    })
    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({ success: true, sent: true, queueId: 'q1' })

    const [first, second] = await Promise.allSettled([
      PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1'),
      PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1'),
    ])

    expect(first.status).toBe('fulfilled')
    expect(second.status).toBe('rejected')
    expect((second as PromiseRejectedResult).reason.message).toMatch('already been cancelled')
    expect(SmsQueueService.queueAndSend as unknown as Mock).toHaveBeenCalledTimes(1)
    // The write itself carries the status guard.
    const eqResult = (update.mock.results[0].value as { eq: Mock }).eq.mock.results[0].value as { not: Mock }
    expect(eqResult.not).toHaveBeenCalledWith('status', 'in', '(cancelled,completed)')
  })

  it('cancelBooking returns smsSideEffects when queueAndSend throws', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'manual_review',
      refund_amount: 0,
      retained_amount: 0,
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockRejectedValue(new Error('queue insert failed'))

    const result = await PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1')

    expect(result).toMatchObject({ success: true })
    expect((result as any).smsSideEffects).toEqual([
      expect.objectContaining({
        triggerType: 'booking_cancelled_manual_review',
        templateKey: 'private_booking_cancelled_manual_review',
        error: 'queue insert failed',
      }),
    ])
    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'booking_cancelled_manual_review',
        template_key: 'private_booking_cancelled_manual_review',
        message_body: bookingCancelledManualReviewMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
        }),
      })
    )
  })

  it('cancelBooking picks booking_cancelled_hold when no money paid on a draft, and calls it a hold', async () => {
    mockCancelBookingSupabase('draft')

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'no_money',
      refund_amount: 0,
      retained_amount: 0,
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-hold-1',
      sent: true,
    })

    await PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1')

    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'booking_cancelled_hold',
        template_key: 'private_booking_cancelled_hold',
        message_body: bookingCancelledHoldMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
        }),
        metadata: expect.objectContaining({
          financial_outcome: 'no_money',
          refund_amount: 0,
          retained_amount: 0,
        }),
      })
    )
  })

  it('cancelBooking: a confirmed booking with no money paid is a booking, not a hold', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'no_money',
      refund_amount: 0,
      retained_amount: 0,
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-hold-1',
      sent: true,
    })

    await PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1')

    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'booking_cancelled_hold',
        template_key: 'private_booking_cancelled_hold',
        message_body: bookingCancelledHoldMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
          wasConfirmed: true,
        }),
        metadata: expect.objectContaining({
          was_confirmed: true,
          financial_outcome: 'no_money',
          refund_amount: 0,
          retained_amount: 0,
        }),
      })
    )
    expect(bookingCancelledHoldMessage({ customerFirstName: 'Alex', eventDate: '20 February 2026', wasConfirmed: true })).not.toMatch(/hold/i)
  })

  it('cancelBooking picks booking_cancelled_refundable when balance paid', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'refundable',
      refund_amount: 450,
      retained_amount: 150,
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-refund-1',
      sent: true,
    })

    await PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1')

    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'booking_cancelled_refundable',
        template_key: 'private_booking_cancelled_refundable',
        message_body: bookingCancelledRefundableMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
          refundAmount: 450,
        }),
        metadata: expect.objectContaining({
          financial_outcome: 'refundable',
          refund_amount: 450,
          retained_amount: 150,
        }),
      })
    )
  })

  // BK-065: the retention decision is made in the cancel dialog, so a cancellation that needs one
  // is refused without it rather than sent as "under review" with nothing recorded as owed.
  it('cancelBooking refuses a cancellation that needs a retention decision without one, and sends nothing', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'gm_review_required',
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 150,
    })

    await expect(PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1')).rejects.toThrow(
      'decide how much of the deposit to keep first',
    )
    expect(SmsQueueService.queueAndSend).not.toHaveBeenCalled()
  })

  it('cancelBooking picks booking_cancelled_retention when a manager retains part of the deposit', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'gm_review_required',
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 150,
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-retention-1',
      sent: true,
    })

    await PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1', {
      retentionDecision: { retainedAmount: 100, reason: 'Supplier costs already incurred' },
    })

    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'booking_cancelled_retention',
        template_key: 'private_booking_cancelled_retention',
        message_body: bookingCancelledRetentionMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
          retainedAmount: 100,
          refundAmount: 50, // unretained deposit refunded
        }),
        metadata: expect.objectContaining({
          financial_outcome: 'gm_review_required',
          refund_amount: 50,
          retained_amount: 100,
        }),
      })
    )
  })

  it('cancelBooking picks booking_cancelled_refundable when a manager retains £0', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'gm_review_required',
      refund_amount: 200,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 150,
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-zero-retention-1',
      sent: true,
    })

    await PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1', {
      retentionDecision: { retainedAmount: 0, reason: 'Goodwill — no costs incurred' },
    })

    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'booking_cancelled_refundable',
        template_key: 'private_booking_cancelled_refundable',
        message_body: bookingCancelledRefundableMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
          refundAmount: 350, // balance + full deposit refunded
        }),
        metadata: expect.objectContaining({
          financial_outcome: 'gm_review_required',
          refund_amount: 350,
          retained_amount: 0,
        }),
      })
    )
  })

  it('cancelBooking rejects a retention decision above the retainable deposit', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'gm_review_required',
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 150,
    })

    await expect(
      PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1', {
        retentionDecision: { retainedAmount: 200, reason: 'Too much' },
      })
    ).rejects.toThrow('Retained amount must be between £0 and £150')

    expect(SmsQueueService.queueAndSend).not.toHaveBeenCalled()
  })

  it('cancelBooking rejects a retention decision when the outcome does not require GM review', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'no_money',
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 0,
    })

    await expect(
      PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1', {
        retentionDecision: { retainedAmount: 0, reason: 'n/a' },
      })
    ).rejects.toThrow('A retention decision only applies to cancellations within 30 days of the event with a paid deposit')

    expect(SmsQueueService.queueAndSend).not.toHaveBeenCalled()
  })

  it('cancelBooking picks booking_cancelled_manual_review when dispute open', async () => {
    mockCancelBookingSupabase()

    mockedGetCancellationOutcome.mockResolvedValue({
      outcome: 'manual_review',
      refund_amount: 0,
      retained_amount: 350,
    })

    ;(SmsQueueService.queueAndSend as unknown as Mock).mockResolvedValue({
      success: true,
      queueId: 'queue-manual-1',
      sent: true,
    })

    await PrivateBookingService.cancelBooking('booking-1', 'Customer requested', 'user-1')

    expect((SmsQueueService.queueAndSend as unknown as Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        trigger_type: 'booking_cancelled_manual_review',
        template_key: 'private_booking_cancelled_manual_review',
        message_body: bookingCancelledManualReviewMessage({
          customerFirstName: 'Alex',
          eventDate: '20 February 2026',
        }),
        metadata: expect.objectContaining({
          financial_outcome: 'manual_review',
          refund_amount: 0,
          retained_amount: 350,
        }),
      })
    )
  })
})
