import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A PAID GROUP DEPOSIT FOLLOWS A PARTY THAT GETS SMALLER IN TIME (owner decision, 6 December 2026).
 *
 * Reduce a paid party 2 or more London calendar days before the booking and the deposit for the
 * places dropped goes back to the guest's PayPal. The function moves real money with nobody
 * watching, so most of these tests are about when it must NOT: cash, seasonal terms, too close to
 * the booking, a party that drops under the line, an unreadable ledger, and money already returned.
 */

const refundPayPalPayment = vi.fn()
const logAuditEvent = vi.fn().mockResolvedValue(undefined)
const alertTableDepositNeedsAPerson = vi.fn().mockResolvedValue(undefined)

vi.mock('@/lib/paypal', () => ({
  PAYPAL_DEFAULT_CURRENCY: 'GBP',
  refundPayPalPayment: (...args: unknown[]) => refundPayPalPayment(...args),
}))
vi.mock('@/lib/payments/stripe', () => ({ createStripeRefund: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('@/services/audit', () => ({
  AuditService: { logAuditEvent: (...args: unknown[]) => logAuditEvent(...args) },
}))
vi.mock('@/lib/table-bookings/deposit-alerts', () => ({
  alertTableDepositNeedsAPerson: (...args: unknown[]) => alertTableDepositNeedsAPerson(...args),
}))

let bookingRow: Record<string, unknown> | null
let bookingReadError: { message: string } | null
let bookingUpdateError: { message: string } | null
const bookingUpdates: Record<string, unknown>[] = []
const refundRowInserts: Record<string, unknown>[] = []
let ledgerRows: { amount: number; status: 'completed' | 'pending' }[] = []
let ledgerReadError: { message: string } | null = null

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'table_bookings') {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: bookingReadError ? null : bookingRow, error: bookingReadError }) }),
          }),
          update: (values: Record<string, unknown>) => {
            bookingUpdates.push(values)
            return { eq: async () => ({ error: bookingUpdateError }) }
          },
        }
      }
      // payment_refunds
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              in: async () => ({ data: ledgerReadError ? null : ledgerRows, error: ledgerReadError }),
            }),
          }),
        }),
        insert: async (values: Record<string, unknown>) => {
          refundRowInserts.push(values)
          return { error: null }
        },
      }
    },
  }),
}))

const { refundDepositForSmallerParty } = await import('./refunds')

/** A party of 10 that paid GBP 100 by PayPal, booked for Saturday 12 December 2026. */
function paidGroupBooking(overrides: Record<string, unknown> = {}) {
  return {
    paypal_deposit_capture_id: 'CAP-10',
    payment_method: 'paypal',
    deposit_amount_locked: 100,
    deposit_amount: 100,
    payment_status: 'completed',
    deposit_refund_status: null,
    booking_date: '2026-12-12',
    deposit_refund_cutoff_days: null,
    deposit_rule: 'group',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // Sunday 6 December 2026, midday in London: six days before the booking.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-06T12:00:00.000Z'))
  bookingUpdates.length = 0
  refundRowInserts.length = 0
  ledgerRows = []
  ledgerReadError = null
  bookingReadError = null
  bookingUpdateError = null
  bookingRow = paidGroupBooking()
  refundPayPalPayment.mockResolvedValue({ refundId: 'REF-SMALLER', status: 'COMPLETED', amount: '20.00', currency: 'GBP' })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('a paid party that gets smaller in time gets the difference back', () => {
  it('refunds GBP 20 when a paid party of 10 becomes 8, and records it everywhere', async () => {
    const result = await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })

    expect(result).toEqual({ refunded: true, amountGbp: 20, heldGbp: 80, refundId: 'REF-SMALLER' })
    expect(refundPayPalPayment).toHaveBeenCalledTimes(1)
    expect(refundPayPalPayment).toHaveBeenCalledWith('CAP-10', 20, 'tbl-paypal-refund-tb-1-smaller-0-2000', 'GBP')
    // The Refund History row, which is what the booking sheet takes off the paid amount.
    expect(refundRowInserts).toHaveLength(1)
    expect(refundRowInserts[0]).toMatchObject({
      source_type: 'table_booking',
      source_id: 'tb-1',
      paypal_capture_id: 'CAP-10',
      paypal_refund_id: 'REF-SMALLER',
      amount: 20,
      original_amount: 100,
      status: 'completed',
      initiated_by_type: 'system',
      reason: 'Party reduced to 8: deposit refunded for the places dropped',
    })
    // The captured amount is never rewritten: a later cancellation works its refund out from it.
    expect(bookingUpdates).toHaveLength(1)
    expect(bookingUpdates[0]).toMatchObject({ deposit_refund_status: 'partially_refunded', payment_status: 'partial_refund' })
    expect(bookingUpdates[0]).not.toHaveProperty('deposit_amount_locked')
    expect(bookingUpdates[0]).not.toHaveProperty('deposit_amount')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'table_booking.deposit_refunded',
      additional_info: expect.objectContaining({ amount_gbp: 20, held_gbp: 80, reason: 'party_reduced', new_party_size: 8 }),
    }))
  })

  it('refunds exactly 2 days before, and not the day before', async () => {
    bookingRow = paidGroupBooking({ booking_date: '2026-12-08' })
    expect((await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })).refunded).toBe(true)

    refundPayPalPayment.mockClear()
    bookingRow = paidGroupBooking({ booking_date: '2026-12-07' })
    expect(await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })).toEqual({ refunded: false, reason: 'not_automatic' })
    expect(refundPayPalPayment).not.toHaveBeenCalled()
  })

  it('counts London calendar days, so late on the evening two days before still qualifies', async () => {
    // 23:30 in London on Thursday 10 December; the booking is on Saturday 12 December.
    vi.setSystemTime(new Date('2026-12-10T23:30:00.000Z'))
    expect((await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })).refunded).toBe(true)
  })

  it('takes earlier refunds off, so a second reduction returns only the new difference', async () => {
    // 10 became 8 earlier (GBP 20 back). Now 8 becomes 7.
    ledgerRows = [{ amount: 20, status: 'completed' }]
    bookingRow = paidGroupBooking({ payment_status: 'partial_refund', deposit_refund_status: 'partially_refunded' })

    const result = await refundDepositForSmallerParty('tb-1', { newPartySize: 7, owedAtNewSizeGbp: 70 })

    expect(result).toMatchObject({ refunded: true, amountGbp: 10, heldGbp: 70 })
    expect(refundPayPalPayment).toHaveBeenCalledWith('CAP-10', 10, 'tbl-paypal-refund-tb-1-smaller-2000-1000', 'GBP')
  })

  it('returns nothing when what is held is already no more than the new size owes', async () => {
    // 10 became 8 (GBP 20 back), grew to 9 at no charge, and is 8 again: GBP 80 held, GBP 80 owed.
    ledgerRows = [{ amount: 20, status: 'pending' }]

    expect(await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })).toEqual({ refunded: false, reason: 'nothing_due' })
    expect(refundPayPalPayment).not.toHaveBeenCalled()
    expect(bookingUpdates).toHaveLength(0)
  })
})

describe('it refuses rather than guesses', () => {
  it.each([
    ['a deposit taken in cash', { paypal_deposit_capture_id: null, payment_method: 'cash' }],
    ['a booking with no PayPal capture', { paypal_deposit_capture_id: null }],
    ['a seasonal deposit', { deposit_rule: 'period', deposit_refund_cutoff_days: 7 }],
    ['a booking whose rule is not recorded', { deposit_rule: null }],
    ['a group booking carrying a seasonal cutoff', { deposit_refund_cutoff_days: 14 }],
    ['a deposit already refunded in full', { payment_status: 'refunded', deposit_refund_status: 'refunded' }],
    ['a booking with no date', { booking_date: null }],
    ['a capture with no amount', { deposit_amount_locked: null, deposit_amount: null }],
  ])('leaves %s for a person', async (_label, overrides) => {
    bookingRow = paidGroupBooking(overrides)

    expect(await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })).toEqual({ refunded: false, reason: 'not_automatic' })
    expect(refundPayPalPayment).not.toHaveBeenCalled()
    expect(bookingUpdates).toHaveLength(0)
    expect(refundRowInserts).toHaveLength(0)
  })

  it('never refunds a party that drops under the line: a manager sends that from the booking', async () => {
    expect(await refundDepositForSmallerParty('tb-1', { newPartySize: 6, owedAtNewSizeGbp: 0 })).toEqual({ refunded: false, reason: 'not_automatic' })
    expect(refundPayPalPayment).not.toHaveBeenCalled()
  })

  it('refunds nothing when the booking cannot be read', async () => {
    bookingReadError = { message: 'schema cache' }
    expect(await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })).toEqual({ refunded: false, reason: 'not_automatic' })
    expect(refundPayPalPayment).not.toHaveBeenCalled()
  })

  it('refunds nothing when the refunds already made cannot be read', async () => {
    ledgerReadError = { message: 'timeout' }
    expect(await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })).toEqual({ refunded: false, reason: 'not_automatic' })
    expect(refundPayPalPayment).not.toHaveBeenCalled()
  })
})

describe('when the money cannot be sent, or cannot be recorded', () => {
  it('says the guest is owed the money, tells a person, and writes nothing to the booking', async () => {
    refundPayPalPayment.mockRejectedValue(new Error('PayPal 503'))

    const result = await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })

    expect(result).toEqual({ refunded: false, reason: 'refund_failed', amountGbp: 20 })
    expect(bookingUpdates).toHaveLength(0)
    expect(refundRowInserts).toHaveLength(0)
    expect(alertTableDepositNeedsAPerson).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bookingId: 'tb-1', kind: 'refund_failed', amountGbp: 20, source: 'table booking party size change' }),
    )
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'table_booking.refund_failed_deposit_owed', operation_status: 'failure' }))
  })

  it('still reports the refund as made when only the booking row could not be updated', async () => {
    bookingUpdateError = { message: 'deadlock' }

    const result = await refundDepositForSmallerParty('tb-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })

    // The money has gone: reporting failure would invite a second refund.
    expect(result).toMatchObject({ refunded: true, amountGbp: 20 })
    expect(alertTableDepositNeedsAPerson).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: 'refund_not_recorded', refundId: 'REF-SMALLER' }),
    )
  })
})
