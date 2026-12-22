/**
 * Walk-in launch (spec §6, §7.3, §7.4, §8.3): canonical deposit precedence
 * for the PayPal create-order endpoint.
 *
 * Precedence (locked > stored > computed):
 *   1. If deposit_amount_locked is set, use it (authoritative).
 *   2. Else if deposit_amount is set on the row, use it (e.g. an unpaid
 *      pending booking holding a stored amount).
 *   3. Else compute the standard rule: £10 per person for 15 or more (Christmas at any size).
 *   4. Waivers always result in 0 (covered by getCanonicalDeposit).
 *
 * Critically, the create-order path must NEVER overwrite a locked amount —
 * once a booking has been paid (or the cash deposit confirmed), the
 * deposit_amount_locked column is sealed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/api/auth', () => ({
  withApiAuth: vi.fn(
    (handler: any, _permissions: string[], request: Request) =>
      handler(request, { id: 'k', name: 'k', permissions: ['payments:capture'], rate_limit: 100, is_active: true })
  ),
}))

const mockSelect = vi.fn()
const mockEq = vi.fn()
const mockSingle = vi.fn()
const mockUpdate = vi.fn()
const mockUpdateEq = vi.fn()

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: mockSelect,
      update: mockUpdate,
    })),
  })),
}))

// Hoisted, unlike the mocks above: the factory below reads these two while the route is being
// imported at the top of the file, before an ordinary const here would exist.
const { mockCreatePayPalOrder, mockGetPayPalOrder } = vi.hoisted(() => ({
  mockCreatePayPalOrder: vi.fn(),
  mockGetPayPalOrder: vi.fn(),
}))
vi.mock('@/lib/paypal', () => ({
  createInlinePayPalOrder: mockCreatePayPalOrder,
  getPayPalOrder: mockGetPayPalOrder,
  isPayPalOrderNotFoundError: (error: unknown) => (error as { status?: number } | null)?.status === 404,
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}))

// Imported once, after the mocks. The route's imports reach the table-booking SMS and email code
// (some 80 modules, plus the Twilio, Resend and Microsoft Graph clients): about half a second to
// load, and far longer in a busy full run. Loading it inside each test after vi.resetModules()
// charged that to the first test's 5 second budget. These tests never run that code and nothing
// they do run keeps state between tests, so one load is enough.
import { POST } from '@/app/api/external/table-bookings/[id]/paypal/create-order/route'

function buildBookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'booking-canonical',
    party_size: 16,
    status: 'pending_payment',
    payment_status: 'pending',
    hold_expires_at: '2099-01-01T12:00:00Z',
    paypal_deposit_order_id: null,
    deposit_amount: null,
    deposit_amount_locked: null,
    deposit_waived: false,
    booking_type: 'regular',
    ...overrides,
  }
}

function mockFetchAndUpdate(booking: ReturnType<typeof buildBookingRow>) {
  mockSingle.mockResolvedValueOnce({ data: booking, error: null })
  mockEq.mockReturnValue({ single: mockSingle })
  mockSelect.mockReturnValue({ eq: mockEq })
  mockUpdateEq.mockResolvedValueOnce({ error: null })
  mockUpdate.mockReturnValue({ eq: mockUpdateEq })
}

async function callRoute(id: string) {
  const req = new NextRequest(
    `http://localhost/api/external/table-bookings/${id}/paypal/create-order`,
    { method: 'POST' }
  )
  return POST(req, { params: Promise.resolve({ id }) })
}

describe('paypal create-order canonical deposit precedence (walk-in launch)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('locked amount wins: uses deposit_amount_locked even when deposit_amount differs', async () => {
    // Edge case: an admin set deposit_amount=120 but the previous capture
    // locked £80. The next order recreate (e.g. customer reopens the link)
    // must not silently bump the charge to £120.
    mockFetchAndUpdate(
      buildBookingRow({
        party_size: 16,
        deposit_amount: 120,
        deposit_amount_locked: 80,
      })
    )
    mockCreatePayPalOrder.mockResolvedValueOnce({ orderId: 'ORDER-LOCKED' })

    const res = await callRoute('booking-canonical')
    expect(res.status).toBe(200)

    expect(mockCreatePayPalOrder).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 80 })
    )
  })

  it('stored amount used when locked is null: deposit_amount=50 wins over the £10*party_size compute', async () => {
    mockFetchAndUpdate(
      buildBookingRow({
        party_size: 16,
        deposit_amount: 50,
        deposit_amount_locked: null,
      })
    )
    mockCreatePayPalOrder.mockResolvedValueOnce({ orderId: 'ORDER-STORED' })

    const res = await callRoute('booking-canonical')
    expect(res.status).toBe(200)

    expect(mockCreatePayPalOrder).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 50 })
    )
  })

  it('falls back to fresh compute when neither locked nor stored is set', async () => {
    // 16 guests * £10 = £160
    mockFetchAndUpdate(
      buildBookingRow({
        party_size: 16,
        deposit_amount: null,
        deposit_amount_locked: null,
      })
    )
    mockCreatePayPalOrder.mockResolvedValueOnce({ orderId: 'ORDER-FRESH' })

    const res = await callRoute('booking-canonical')
    expect(res.status).toBe(200)

    expect(mockCreatePayPalOrder).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 160 })
    )
  })

  it('NEVER persists deposit_amount on the create-order path, even when canonical resolves from stored', async () => {
    mockFetchAndUpdate(
      buildBookingRow({
        party_size: 16,
        deposit_amount: 50,
        deposit_amount_locked: null,
      })
    )
    mockCreatePayPalOrder.mockResolvedValueOnce({ orderId: 'ORDER-NO-OVERWRITE' })

    await callRoute('booking-canonical')

    // Spec §7.3, §7.4: the create-order path may only persist
    // paypal_deposit_order_id. It must never write deposit_amount or
    // deposit_amount_locked — those are owned by the capture/confirm path.
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    const updatePayload = mockUpdate.mock.calls[0]?.[0]
    expect(updatePayload).toEqual({ paypal_deposit_order_id: 'ORDER-NO-OVERWRITE', paypal_deposit_order_closed_at: null, paypal_deposit_checked_at: null })
    expect(updatePayload).not.toHaveProperty('deposit_amount')
    expect(updatePayload).not.toHaveProperty('deposit_amount_locked')
  })

  it('rejects with 400 when canonical resolves to 0 (no deposit required)', async () => {
    // party_size=4 is below the 15-guest threshold; locked/stored both null;
    // canonical compute = 0 → no order should be created.
    mockFetchAndUpdate(
      buildBookingRow({
        party_size: 4,
        deposit_amount: null,
        deposit_amount_locked: null,
      })
    )

    const res = await callRoute('booking-canonical')
    expect(res.status).toBe(400)
    expect(mockCreatePayPalOrder).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // Defects ARCH-002 / SEC-002 / WF-002 / AB-004: stale cached order must not
  // be returned without verifying its amount against the current canonical.
  describe('cached order stale-amount guard', () => {
    /** Booking fetch, then updates that resolve whether awaited after one .eq() or two. */
    function mockTwoUpdates(booking: ReturnType<typeof buildBookingRow>) {
      mockSingle.mockResolvedValueOnce({ data: booking, error: null })
      mockEq.mockReturnValue({ single: mockSingle })
      mockSelect.mockReturnValue({ eq: mockEq })
      const updateChain: Record<string, unknown> = {}
      updateChain.eq = vi.fn(() => updateChain)
      updateChain.then = (resolve: (value: unknown) => void) => resolve({ error: null })
      mockUpdate.mockReturnValue(updateChain)
    }

    it('reuses cached order when PayPal can still take payment on it for the current canonical', async () => {
      mockFetchAndUpdate(
        buildBookingRow({
          party_size: 16,
          paypal_deposit_order_id: 'ORDER-CACHED-MATCH',
          deposit_amount: null,
          deposit_amount_locked: null,
        })
      )
      mockGetPayPalOrder.mockResolvedValueOnce({
        status: 'APPROVED',
        purchase_units: [{ amount: { value: '160.00', currency_code: 'GBP' } }],
      })

      const res = await callRoute('booking-canonical')
      expect(res.status).toBe(200)
      const json = await (res as Response).json()
      expect(json.orderId).toBe('ORDER-CACHED-MATCH')
      expect(mockCreatePayPalOrder).not.toHaveBeenCalled()
      // No update calls — we reused the cached order.
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('invalidates cached order and creates a fresh one when canonical drifted', async () => {
      // Party-size resize down to 15 means canonical = £150 but the cached
      // PayPal order is for £120. Old order must be cleared.
      mockTwoUpdates(
        buildBookingRow({
          party_size: 15,
          paypal_deposit_order_id: 'ORDER-CACHED-STALE',
          deposit_amount: null,
          deposit_amount_locked: null,
        })
      )
      mockGetPayPalOrder.mockResolvedValueOnce({
        status: 'CREATED',
        purchase_units: [{ amount: { value: '120.00', currency_code: 'GBP' } }],
      })
      mockCreatePayPalOrder.mockResolvedValueOnce({ orderId: 'ORDER-FRESH-150' })

      const res = await callRoute('booking-canonical')
      expect(res.status).toBe(200)
      const json = await (res as Response).json()
      expect(json.orderId).toBe('ORDER-FRESH-150')

      // Fresh order created at the new canonical amount, under a key PayPal has not seen, so it
      // cannot hand the dead order back.
      expect(mockCreatePayPalOrder).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 150, requestId: 'tb-deposit-booking-canonical-15000-ORDER-CACHED-STALE' })
      )

      // Two updates: invalidation + fresh persistence.
      expect(mockUpdate).toHaveBeenCalledTimes(2)
      expect(mockUpdate.mock.calls[0]?.[0]).toEqual({ paypal_deposit_order_id: null })
      expect(mockUpdate.mock.calls[1]?.[0]).toEqual({ paypal_deposit_order_id: 'ORDER-FRESH-150', paypal_deposit_order_closed_at: null, paypal_deposit_checked_at: null })
    })

    it.each(['VOIDED', 'COMPLETED_BUT_UNKNOWN', 'PAYER_ACTION_REQUIRED'])(
      'replaces a cached order PayPal can no longer take payment on (%s), even at the right amount',
      async (status) => {
        mockTwoUpdates(buildBookingRow({ party_size: 16, paypal_deposit_order_id: 'ORDER-DEAD', deposit_amount: null, deposit_amount_locked: null }))
        mockGetPayPalOrder.mockResolvedValueOnce({ status, purchase_units: [{ amount: { value: '160.00', currency_code: 'GBP' } }] })
        mockCreatePayPalOrder.mockResolvedValueOnce({ orderId: 'ORDER-FRESH' })

        const res = await callRoute('booking-canonical')

        expect((await (res as Response).json()).orderId).toBe('ORDER-FRESH')
        expect(mockUpdate.mock.calls[0]?.[0]).toEqual({ paypal_deposit_order_id: null })
      },
    )

    it('replaces a cached order PayPal has never heard of', async () => {
      mockTwoUpdates(buildBookingRow({ party_size: 16, paypal_deposit_order_id: 'ORDER-GONE', deposit_amount: null, deposit_amount_locked: null }))
      mockGetPayPalOrder.mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }))
      mockCreatePayPalOrder.mockResolvedValueOnce({ orderId: 'ORDER-FRESH' })

      const res = await callRoute('booking-canonical')

      expect(res.status).toBe(200)
      expect(mockUpdate.mock.calls[0]?.[0]).toEqual({ paypal_deposit_order_id: null })
    })

    it('never replaces an order the guest has already paid on', async () => {
      mockTwoUpdates(buildBookingRow({ party_size: 16, paypal_deposit_order_id: 'ORDER-PAID', deposit_amount: null, deposit_amount_locked: null }))
      mockGetPayPalOrder.mockResolvedValueOnce({ status: 'COMPLETED', purchase_units: [{ amount: { value: '160.00', currency_code: 'GBP' } }] })

      const res = await callRoute('booking-canonical')

      expect(res.status).toBe(409)
      expect((await (res as Response).json()).code).toBe('DEPOSIT_ALREADY_PAID')
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockCreatePayPalOrder).not.toHaveBeenCalled()
    })

    it('leaves the cached order alone and asks to try again when PayPal cannot be read', async () => {
      mockTwoUpdates(
        buildBookingRow({
          party_size: 16,
          paypal_deposit_order_id: 'ORDER-CACHED-UNVERIFIABLE',
          deposit_amount: null,
          deposit_amount_locked: null,
        })
      )
      mockGetPayPalOrder.mockRejectedValueOnce(new Error('PayPal API down'))

      const res = await callRoute('booking-canonical')
      expect(res.status).toBe(502)
      // The stored order may be one the guest has paid on: it is the only trail to it.
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockCreatePayPalOrder).not.toHaveBeenCalled()
    })
  })
})
