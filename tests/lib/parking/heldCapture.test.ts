import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

// BK-019 for parking (cross-app review, 19 December 2026): only a COMPLETED capture confirms a
// parking booking. A capture PayPal holds for review (PENDING) is left for the webhook, a later
// denial of a paid-but-held row is marked failed with a manager alert, and ORDER_ALREADY_CAPTURED
// is recovered by re-reading the order. Real payment code against an in-memory database.

vi.mock('@/lib/paypal', () => ({
  PAYPAL_DEFAULT_CURRENCY: 'GBP',
  createSimplePayPalOrder: vi.fn(),
  capturePayPalPayment: vi.fn(),
  getPayPalOrder: vi.fn(),
  isPayPalOrderAlreadyCapturedError: vi.fn((error: unknown) => (error as { alreadyCaptured?: boolean })?.alreadyCaptured === true),
}))
vi.mock('@/lib/money-alerts', () => ({
  alertMoneyNeedsAPerson: vi.fn(async () => ({ sent: true, duplicate: false })),
  formatPounds: (amount: number | null | undefined) => (typeof amount === 'number' ? `£${amount.toFixed(2)}` : 'an unknown amount'),
}))
vi.mock('@/lib/twilio', () => ({ sendSMS: vi.fn() }))
vi.mock('@/lib/parking/sms-safety', () => ({ resolveParkingSmsEligibility: vi.fn() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/notifications/notify', () => ({
  notifyCustomer: vi.fn(async (input: { email?: Record<string, unknown> & { to?: string | null } }) => {
    const { sendEmail: email } = await import('@/lib/email/emailService')
    const r = (await (email as unknown as (o: unknown) => Promise<{ success: boolean }>)(input.email)) ?? { success: false }
    const attempt = { channel: 'email', success: r.success, code: null, logFailure: false, messageId: null, error: null }
    return { selectedChannels: ['email'], attempts: [attempt], finalStatus: r.success ? 'sent' : 'failed', sentChannel: r.success ? 'email' : null, fallbackUsed: false }
  }),
}))

import { capturePayPalPayment, getPayPalOrder } from '@/lib/paypal'
import { alertMoneyNeedsAPerson } from '@/lib/money-alerts'
import { resolveParkingSmsEligibility } from '@/lib/parking/sms-safety'
import { sendEmail } from '@/lib/email/emailService'
import {
  captureParkingPayment,
  ParkingCaptureDeclinedError,
  ParkingCapturePendingError,
  reconcileCapturedParkingPayment,
} from '@/lib/parking/payments'
import { handlePaymentCompleted, handlePaymentDenied } from '@/lib/paypal-domains/parking'
import type { ParkingBooking } from '@/types/parking'

const BOOKING_ID = 'booking-1'

function booking(overrides: Partial<ParkingBooking> = {}): ParkingBooking {
  return {
    id: BOOKING_ID,
    reference: 'PAR-20261201-0001',
    customer_id: 'customer-1',
    customer_first_name: 'Sam',
    customer_last_name: 'Jones',
    customer_mobile: '+447700900123',
    customer_email: 'sam@example.com',
    vehicle_registration: 'AB12CDE',
    start_at: '2026-12-01T10:00:00.000Z',
    end_at: '2026-12-10T10:00:00.000Z',
    duration_minutes: 9 * 24 * 60,
    calculated_price: 75,
    override_price: null,
    status: 'pending_payment',
    payment_status: 'pending',
    payment_due_at: '2026-09-02T10:00:00.000Z',
    updated_at: '2026-09-01T09:00:00.000Z',
    ...overrides,
  } as ParkingBooking
}

function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pay-1',
    booking_id: BOOKING_ID,
    status: 'pending',
    amount: 75,
    currency: 'GBP',
    provider: 'paypal',
    transaction_id: null,
    paypal_order_id: 'ORDER-1',
    paid_at: null,
    created_at: '2026-09-01T09:00:00.000Z',
    metadata: { approve_url: 'https://paypal.test/approve/1' },
    ...overrides,
  }
}

function seed(b: ParkingBooking = booking(), payments = [payment()]): FakeDb {
  return createFakeDb({
    parking_bookings: [{ ...b }],
    parking_booking_payments: payments.map((row) => ({ ...row })),
    payment_refunds: [],
    parking_booking_notifications: [],
    audit_logs: [],
  })
}

const order = { status: 'APPROVED', purchase_units: [{ custom_id: BOOKING_ID, amount: { value: '75.00', currency_code: 'GBP' } }] }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(resolveParkingSmsEligibility).mockResolvedValue({ allowed: true } as never)
  vi.mocked(sendEmail).mockResolvedValue({ success: true } as never)
  vi.mocked(getPayPalOrder).mockResolvedValue(order as never)
})

describe('captureParkingPayment: capture status', () => {
  it('does not confirm a capture PayPal is holding; stores the hold and tells a manager', async () => {
    const db = seed()
    vi.mocked(capturePayPalPayment).mockResolvedValue({
      transactionId: 'CAP-1', amount: '75.00', captureStatus: 'PENDING', captureStatusReason: 'PENDING_REVIEW',
    } as never)

    await expect(captureParkingPayment(booking(), 'ORDER-1', { client: db.client as never })).rejects.toBeInstanceOf(ParkingCapturePendingError)

    const row = db.rows('parking_booking_payments')[0]
    expect(row).toMatchObject({ status: 'pending', transaction_id: 'CAP-1' })
    expect(row.metadata).toMatchObject({ capture_status: 'PENDING', approve_url: 'https://paypal.test/approve/1' })
    expect(db.rows('parking_bookings')[0]).toMatchObject({ status: 'pending_payment', payment_status: 'pending' })
    expect(alertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ domain: 'parking', kind: 'capture_pending' }))
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('refuses a second capture while PayPal holds the first, without calling PayPal', async () => {
    const db = seed(booking(), [payment({ transaction_id: 'CAP-1', metadata: { capture_status: 'PENDING' } })])
    await expect(captureParkingPayment(booking(), 'ORDER-1', { client: db.client as never })).rejects.toBeInstanceOf(ParkingCapturePendingError)
    expect(capturePayPalPayment).not.toHaveBeenCalled()
  })

  it('marks a refused capture failed and confirms nothing', async () => {
    const db = seed()
    vi.mocked(capturePayPalPayment).mockResolvedValue({ transactionId: 'CAP-1', amount: '75.00', captureStatus: 'DECLINED' } as never)
    await expect(captureParkingPayment(booking(), 'ORDER-1', { client: db.client as never })).rejects.toBeInstanceOf(ParkingCaptureDeclinedError)
    expect(db.rows('parking_booking_payments')[0].status).toBe('failed')
    expect(db.rows('parking_bookings')[0].status).toBe('pending_payment')
  })

  it('alerts a manager when the amount captured does not match', async () => {
    const db = seed()
    vi.mocked(capturePayPalPayment).mockResolvedValue({ transactionId: 'CAP-1', amount: '70.00', captureStatus: 'COMPLETED' } as never)
    await expect(captureParkingPayment(booking(), 'ORDER-1', { client: db.client as never })).rejects.toThrow('does not match')
    expect(alertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'capture_amount_mismatch' }))
  })

  it('alerts a manager when the money is taken but the row cannot be saved', async () => {
    const db = seed()
    vi.mocked(capturePayPalPayment).mockResolvedValue({ transactionId: 'CAP-1', amount: '75.00', captureStatus: 'COMPLETED' } as never)
    db.failNext({ table: 'parking_booking_payments', operation: 'update', message: 'boom', times: 1 })
    await expect(captureParkingPayment(booking(), 'ORDER-1', { client: db.client as never })).rejects.toThrow('Failed to update payment status')
    expect(alertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'capture_record_failed' }))
  })

  it('confirms a completed capture', async () => {
    const db = seed()
    vi.mocked(capturePayPalPayment).mockResolvedValue({ transactionId: 'CAP-1', amount: '75.00', captureStatus: 'COMPLETED' } as never)
    const result = await captureParkingPayment(booking(), 'ORDER-1', { client: db.client as never })
    expect(result).toMatchObject({ status: 'confirmed', payment_status: 'paid' })
    expect(alertMoneyNeedsAPerson).not.toHaveBeenCalled()
  })

  it('recovers ORDER_ALREADY_CAPTURED by recording the completed capture', async () => {
    const db = seed()
    vi.mocked(capturePayPalPayment).mockRejectedValue(Object.assign(new Error('already'), { alreadyCaptured: true }))
    vi.mocked(getPayPalOrder)
      .mockResolvedValueOnce(order as never)
      .mockResolvedValueOnce({
        status: 'COMPLETED',
        purchase_units: [{ custom_id: BOOKING_ID, payments: { captures: [{ id: 'CAP-1', status: 'COMPLETED', amount: { value: '75.00', currency_code: 'GBP' } }] } }],
      } as never)

    const result = await captureParkingPayment(booking(), 'ORDER-1', { client: db.client as never })
    expect(result).toMatchObject({ status: 'confirmed', payment_status: 'paid' })
    expect(db.rows('parking_booking_payments')[0]).toMatchObject({ status: 'paid', transaction_id: 'CAP-1' })
  })

  it('reconciliation leaves an order whose capture PayPal is still holding', async () => {
    const db = seed()
    vi.mocked(getPayPalOrder).mockResolvedValue({
      status: 'COMPLETED',
      purchase_units: [{ custom_id: BOOKING_ID, payments: { captures: [{ id: 'CAP-1', status: 'PENDING', amount: { value: '75.00', currency_code: 'GBP' } }] } }],
    } as never)
    await expect(reconcileCapturedParkingPayment(booking(), 'ORDER-1', { client: db.client as never })).resolves.toBeNull()
    expect(db.rows('parking_booking_payments')[0].status).toBe('pending')
  })
})

describe('the PayPal webhook for a held parking capture', () => {
  it('confirms the booking and sends the confirmation when PayPal releases the hold', async () => {
    const db = seed(booking(), [payment({ transaction_id: 'CAP-1', metadata: { capture_status: 'PENDING' } })])
    await handlePaymentCompleted(db.client as never, {
      id: 'WH-1',
      resource: { id: 'CAP-1', custom_id: BOOKING_ID, amount: { value: '75.00', currency_code: 'GBP' }, supplementary_data: { related_ids: { order_id: 'ORDER-1' } } },
    })
    expect(db.rows('parking_bookings')[0]).toMatchObject({ status: 'confirmed', payment_status: 'paid' })
    const subjects = vi.mocked(sendEmail).mock.calls.map((call) => (call[0] as unknown as { subject: string }).subject)
    expect(subjects).toContain('Your parking is confirmed, PAR-20261201-0001')
  })

  it('a denial of a held capture marks it failed and tells the manager', async () => {
    const db = seed(booking(), [payment({ transaction_id: 'CAP-1', metadata: { capture_status: 'PENDING' } })])
    await handlePaymentDenied(db.client as never, {
      id: 'WH-2',
      resource: { id: 'CAP-1', custom_id: BOOKING_ID, status_details: { reason: 'DENIED' }, supplementary_data: { related_ids: { order_id: 'ORDER-1' } } },
    })
    expect(db.rows('parking_booking_payments')[0].status).toBe('failed')
    expect(db.rows('parking_bookings')[0].payment_status).toBe('failed')
    expect(alertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'held_capture_denied' }))
  })

  it('a later denial of a row recorded paid while held marks it failed and alerts a manager', async () => {
    const db = seed(
      booking({ status: 'confirmed', payment_status: 'paid' }),
      [payment({ status: 'paid', transaction_id: 'CAP-1', metadata: { captureStatus: 'PENDING', transactionId: 'CAP-1' } })]
    )
    await handlePaymentDenied(db.client as never, {
      id: 'WH-3',
      resource: { id: 'CAP-1', custom_id: BOOKING_ID, status_details: { reason: 'DENIED' }, supplementary_data: { related_ids: { order_id: 'ORDER-1' } } },
    })
    expect(db.rows('parking_booking_payments')[0]).toMatchObject({ status: 'failed' })
    expect(db.rows('parking_bookings')[0].payment_status).toBe('failed')
    expect(alertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'paid_capture_denied' }))
  })

  it('a stale denial of a completed, paid capture still changes nothing', async () => {
    const db = seed(
      booking({ status: 'confirmed', payment_status: 'paid' }),
      [payment({ status: 'paid', transaction_id: 'CAP-1', metadata: { captureStatus: 'COMPLETED' } })]
    )
    await handlePaymentDenied(db.client as never, {
      id: 'WH-4',
      resource: { id: 'CAP-1', custom_id: BOOKING_ID, supplementary_data: { related_ids: { order_id: 'ORDER-1' } } },
    })
    expect(db.rows('parking_booking_payments')[0].status).toBe('paid')
    expect(db.rows('parking_bookings')[0].payment_status).toBe('paid')
    expect(alertMoneyNeedsAPerson).not.toHaveBeenCalled()
  })
})
