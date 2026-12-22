import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}))

import { createAdminClient } from '@/lib/supabase/admin'
import {
  getPrivateBookingPaidTotals,
  getPrivateBookingCancellationOutcome,
} from '@/services/private-bookings/financial'

const mockedCreateAdminClient = createAdminClient as unknown as Mock

type BookingRow = {
  deposit_amount: number | null
  deposit_paid_date: string | null
  event_date?: string | null
  date_tbd?: boolean | null
  has_open_dispute?: boolean | null
}

type PaymentRow = {
  amount: number | null
  notes: string | null
}

function mockSupabase(opts: {
  booking?: BookingRow | null
  bookingError?: { message: string } | null
  payments?: PaymentRow[]
  paymentsError?: { message: string } | null
  refunds?: Array<{ amount: number }>
  refundsError?: { message: string } | null
}): void {
  const bookingSingle = vi.fn().mockResolvedValue({
    data: opts.booking ?? null,
    error: opts.bookingError ?? (opts.booking ? null : { message: 'not found' }),
  })
  const bookingEq = vi.fn().mockReturnValue({ single: bookingSingle })
  const bookingSelect = vi.fn().mockReturnValue({ eq: bookingEq, in: vi.fn(async (_key: string, ids: string[]) => ({ data: opts.booking ? ids.map(id => ({ id, invoice_id: null })) : [], error: opts.bookingError ?? null })) })

  const paymentsEq = vi.fn().mockResolvedValue({
    data: opts.payments ?? [],
    error: opts.paymentsError ?? null,
  })
  const paymentsSelect = vi.fn().mockReturnValue({ eq: paymentsEq, in: vi.fn(async (_key: string, ids: string[]) => ({ data: (opts.payments ?? []).map((payment, index) => ({ ...payment, id: String(index), booking_id: ids[0], method: 'cash', created_at: '2026-01-10' })), error: opts.paymentsError ?? null })) })

  mockedCreateAdminClient.mockReturnValue({
    from: vi.fn((table: string) => {
      if (table === 'private_bookings') {
        return { select: bookingSelect }
      }
      if (table === 'private_booking_invoices') return { select: () => ({ in: async () => ({ data: [], error: null }) }) }
      if (table === 'private_booking_payments') {
        return { select: paymentsSelect }
      }
      if (table === 'payment_refunds') {
        const result = { data: opts.refunds ?? [], error: opts.refundsError ?? null }
        const chain: Record<string, unknown> = {}
        chain.eq = vi.fn(() => chain)
        chain.then = (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve)
        return { select: vi.fn(() => chain) }
      }
      throw new Error(`Unexpected table: ${table}`)
    }),
  })
}

describe('getPrivateBookingPaidTotals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns zeros when no deposit and no payments', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: null },
      payments: [],
    })

    const totals = await getPrivateBookingPaidTotals('booking-1')

    expect(totals).toEqual({
      deposit_paid: 0,
      balance_payments_total: 0,
      refunds_total: 0,
      total_paid: 0,
      has_open_dispute: false,
      event_date: null,
      date_tbd: false,
    })
  })

  it('includes deposit_amount when deposit_paid_date is set', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: '2026-01-10' },
      payments: [],
    })

    const totals = await getPrivateBookingPaidTotals('booking-2')

    expect(totals.deposit_paid).toBe(150)
    expect(totals.total_paid).toBe(150)
    expect(totals.balance_payments_total).toBe(0)
    expect(totals.has_open_dispute).toBe(false)
  })

  it('sums balance payments from private_booking_payments', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: '2026-01-10' },
      payments: [
        { amount: 100, notes: null },
        { amount: 50, notes: 'topped up' },
      ],
    })

    const totals = await getPrivateBookingPaidTotals('booking-3')

    expect(totals.deposit_paid).toBe(150)
    expect(totals.balance_payments_total).toBe(150)
    expect(totals.total_paid).toBe(300)
    expect(totals.has_open_dispute).toBe(false)
  })

  it('flags has_open_dispute from the structured booking flag', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: '2026-01-10', has_open_dispute: true },
      payments: [
        { amount: 100, notes: null },
      ],
    })

    const totals = await getPrivateBookingPaidTotals('booking-d1')

    expect(totals.has_open_dispute).toBe(true)
  })

  it('does not infer disputes from free-text payment notes', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: '2026-01-10', has_open_dispute: false },
      payments: [
        { amount: 100, notes: 'opened a dispute via Stripe' },
      ],
    })

    const totals = await getPrivateBookingPaidTotals('booking-d2')

    expect(totals.has_open_dispute).toBe(false)
  })

  it('takes completed refunds off the deposit first, then off the balance payments', async () => {
    mockSupabase({
      booking: { deposit_amount: 250, deposit_paid_date: '2026-01-10' },
      payments: [{ amount: 400, notes: null }],
      refunds: [{ amount: 200 }, { amount: 100 }],
    })

    const totals = await getPrivateBookingPaidTotals('booking-refunded')

    expect(totals.refunds_total).toBe(300)
    expect(totals.deposit_paid).toBe(0)
    expect(totals.balance_payments_total).toBe(350)
    expect(totals.total_paid).toBe(350)
  })

  it('fails closed when the refunds cannot be read', async () => {
    mockSupabase({
      booking: { deposit_amount: 250, deposit_paid_date: '2026-01-10' },
      refundsError: { message: 'down' },
    })

    await expect(getPrivateBookingPaidTotals('booking-x')).rejects.toThrow('Could not load booking payment totals')
  })

  it('fails closed when booking cannot be loaded', async () => {
    mockSupabase({
      booking: null,
      bookingError: { message: 'not found' },
    })

    await expect(getPrivateBookingPaidTotals('missing-booking')).rejects.toThrow('Could not load booking payment totals')
  })
})

describe('getPrivateBookingCancellationOutcome', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns no_money when nothing paid', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: null },
      payments: [],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-1')

    expect(outcome.outcome).toBe('no_money')
    expect(outcome.refund_amount).toBe(0)
    expect(outcome.retained_amount).toBe(0)
  })

  it('promises nothing back for a deposit already refunded in full', async () => {
    mockSupabase({
      booking: { deposit_amount: 250, deposit_paid_date: '2026-01-10', event_date: '2099-06-01' },
      payments: [],
      refunds: [{ amount: 250 }],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-already-refunded')

    expect(outcome.outcome).toBe('no_money')
    expect(outcome.refund_amount).toBe(0)
  })

  it('works the 30-day refund out on what is still held after a part refund', async () => {
    mockSupabase({
      booking: { deposit_amount: 250, deposit_paid_date: '2026-01-10', event_date: '2099-06-01' },
      payments: [],
      refunds: [{ amount: 50 }],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-part-refunded')

    expect(outcome.outcome).toBe('deposit_partial_refund')
    expect(outcome.deposit_deduction).toBe(10)
    expect(outcome.refund_amount).toBe(190)
  })

  it('reports the refunds already made, so the refund owed can be measured against every refund', async () => {
    mockSupabase({
      booking: { deposit_amount: 250, deposit_paid_date: '2026-01-10', event_date: '2099-06-01' },
      payments: [],
      refunds: [{ amount: 100 }],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-part-refunded-100')

    expect(outcome.refund_amount).toBe(142.5)
    expect(outcome.refunds_already_made).toBe(100)
  })

  it('returns gm_review_required when deposit paid within 30 days (retention is a manager decision, SOP §14)', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: '2026-01-10' },
      payments: [],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-4')

    expect(outcome.outcome).toBe('gm_review_required')
    expect(outcome.retained_amount).toBe(0)
    expect(outcome.refund_amount).toBe(0)
    expect(outcome.deposit_deduction).toBe(0)
    expect(outcome.max_retainable).toBe(150)
  })

  it('keeps balance payments refundable in gm_review_required (deposit paid + balance, <30 days)', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: '2026-01-10' },
      payments: [
        { amount: 200, notes: null },
        { amount: 250, notes: 'top-up' },
      ],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-5')

    expect(outcome.outcome).toBe('gm_review_required')
    expect(outcome.refund_amount).toBe(450)
    expect(outcome.retained_amount).toBe(0)
    expect(outcome.max_retainable).toBe(150)
  })

  it('returns refundable when only balance payments exist (no deposit paid, <30 days)', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: null },
      payments: [
        { amount: 200, notes: null },
        { amount: 250, notes: 'top-up' },
      ],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-5b')

    expect(outcome.outcome).toBe('refundable')
    expect(outcome.refund_amount).toBe(450)
    expect(outcome.retained_amount).toBe(0)
    expect(outcome.max_retainable).toBe(0)
  })

  it('returns manual_review when has_open_dispute is true', async () => {
    mockSupabase({
      booking: { deposit_amount: 150, deposit_paid_date: '2026-01-10', has_open_dispute: true },
      payments: [
        { amount: 200, notes: null },
      ],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-6')

    expect(outcome.outcome).toBe('manual_review')
    expect(outcome.refund_amount).toBe(0)
    // retained_amount mirrors total_paid in manual review so ops know what's at stake
    expect(outcome.retained_amount).toBe(350)
  })

  it('manual_review takes precedence over other outcomes even when no money was paid', async () => {
    mockSupabase({
      booking: { deposit_amount: 0, deposit_paid_date: null, has_open_dispute: true },
      payments: [
        { amount: 0, notes: null },
      ],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-7')

    expect(outcome.outcome).toBe('manual_review')
  })

  it('uses Europe/London calendar days for the 30-day deposit refund threshold', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-24T23:30:00.000Z')) // 25 Jun 2026 in London
    mockSupabase({
      booking: {
        deposit_amount: 150,
        deposit_paid_date: '2026-01-10',
        event_date: '2026-07-24', // 29 days away in London — inside the review window
      },
      payments: [],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-london-boundary')

    expect(outcome.outcome).toBe('gm_review_required')
    expect(outcome.retained_amount).toBe(0)
    expect(outcome.refund_amount).toBe(0)
    expect(outcome.max_retainable).toBe(150)
  })

  it('applies the 5% admin deduction at 30+ days before the event', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-24T23:30:00.000Z')) // 25 Jun 2026 in London
    mockSupabase({
      booking: {
        deposit_amount: 150,
        deposit_paid_date: '2026-01-10',
        event_date: '2026-07-25', // exactly 30 days away in London
      },
      payments: [],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-30-day-boundary')

    expect(outcome.outcome).toBe('deposit_partial_refund')
    expect(outcome.deposit_deduction).toBe(7.5)
    expect(outcome.retained_amount).toBe(7.5)
    expect(outcome.refund_amount).toBe(142.5)
    expect(outcome.max_retainable).toBe(0)
  })
  it('treats a date-to-be-confirmed booking as cancelled 30+ days out, not by its placeholder date (BK-157)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-28T10:00:00.000Z'))
    mockSupabase({
      booking: {
        deposit_amount: 150,
        deposit_paid_date: '2026-10-20',
        // The placeholder createBooking writes for a TBD booking: the day the enquiry came in.
        event_date: '2026-10-20',
        date_tbd: true,
      },
      payments: [],
    })

    const outcome = await getPrivateBookingCancellationOutcome('booking-tbd')

    expect(outcome.outcome).toBe('deposit_partial_refund')
    expect(outcome.deposit_deduction).toBe(7.5)
    expect(outcome.refund_amount).toBe(142.5)
    vi.useRealTimers()
  })
})
