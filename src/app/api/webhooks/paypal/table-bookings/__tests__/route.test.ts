import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

// ── Module mocks ──────────────────────────────────────────────────────────────

// The route now goes through the shared gate, which resolves the id from PayPal by endpoint
// URL and reports exactly why a verification failed. What the gate accepts is proved against
// the real helper in tests/lib/paypalWebhookVerification.test.ts.
vi.mock('@/lib/paypal-webhook-gate', async () => {
  const { paypalGateModuleMock } = await import('@/../tests/helpers/paypalGateMock')
  return paypalGateModuleMock()
})

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn() },
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}))

// Idempotency mock — default to 'claimed' (first-time processing) so happy-path tests pass
vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: vi.fn().mockResolvedValue({ state: 'claimed' }),
  computeIdempotencyRequestHash: vi.fn().mockReturnValue('test-hash'),
  persistIdempotencyResponse: vi.fn().mockResolvedValue(undefined),
  releaseIdempotencyClaim: vi.fn().mockResolvedValue(undefined),
}))

// ── Supabase mock helpers ─────────────────────────────────────────────────────

/**
 * Build a chainable Supabase mock per test.
 * Only needs to handle webhook_logs inserts and table_bookings select/update —
 * idempotency is now handled by the @/lib/api/idempotency module mock above.
 */
function createSupabaseMock({
  existingBooking = null,
  bookingUpdateError = null,
}: {
  existingBooking?: {
    id: string
    status: string
    payment_status: string
    hold_expires_at: string | null
    paypal_deposit_order_id: string
    paypal_deposit_capture_id: string | null
    customer_id?: string | null
    party_size?: number
    deposit_amount?: number | null
  } | null
  bookingUpdateError?: { message: string } | null
} = {}) {
  // webhook_logs — insert always succeeds
  const wlInsert = vi.fn().mockResolvedValue({ error: null })

  // table_bookings — select chain for booking lookup
  const tbMaybeSingle = vi.fn().mockResolvedValue({ data: existingBooking, error: null })
  const tbSelectEq = vi.fn().mockReturnValue({ maybeSingle: tbMaybeSingle })
  const tbSelect = vi.fn().mockReturnValue({ eq: tbSelectEq })

  // table_bookings — update chain: .eq().is().not().select().maybeSingle(), one row changed
  const tbUpdateChain: Record<string, unknown> = {}
  for (const m of ['eq', 'is', 'not', 'select']) tbUpdateChain[m] = vi.fn().mockReturnValue(tbUpdateChain)
  tbUpdateChain.maybeSingle = vi.fn().mockResolvedValue(
    bookingUpdateError ? { data: null, error: bookingUpdateError } : { data: { id: existingBooking?.id ?? null }, error: null },
  )
  const tbUpdate = vi.fn().mockReturnValue(tbUpdateChain)

  const from = vi.fn().mockImplementation((table: string) => {
    if (table === 'webhook_logs') {
      return { insert: wlInsert }
    }
    if (table === 'table_bookings') {
      return { select: tbSelect, update: tbUpdate }
    }
    return {}
  })

  return {
    from,
    _tbUpdate: tbUpdate,
    _wlInsert: wlInsert,
  }
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

// Imported once, up here, like every other PayPal webhook suite. The route pulls in the shared
// dispatcher and with it all five payment domains (some 140 modules, plus googleapis and twilio),
// which takes a second to load and several on a busy machine. Loading it inside each test after
// vi.resetModules() charged that load to the first test's 5 second budget, and under full-suite
// load it timed out. Nothing in that graph keeps state between tests, so one load is enough.
import { gatePayPalWebhook } from '@/lib/paypal-webhook-gate'
import { claimIdempotencyKey, persistIdempotencyResponse } from '@/lib/api/idempotency'
import { createAdminClient } from '@/lib/supabase/admin'
import { gateSignatureRejected } from '@/../tests/helpers/paypalGateMock'
import { POST } from '../route'

// ── Test data helpers ─────────────────────────────────────────────────────────

const VALID_EVENT_ID = 'WH-PAYPAL-EVENT-001'
const VALID_ORDER_ID = 'PAYPAL-ORDER-ABC123'
const VALID_CAPTURE_ID = 'PAYPAL-CAPTURE-XYZ789'
const VALID_BOOKING_ID = 'booking-uuid-0001'

const VALID_WEBHOOK_HEADERS = {
  'content-type': 'application/json',
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.paypal.com/v1/notifications/certs/CERT-123',
  'paypal-transmission-id': 'tx-id-123',
  'paypal-transmission-time': '2026-03-15T00:00:00Z',
  'paypal-transmission-sig': 'signature-value',
}

function makeCaptureCompletedBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: VALID_EVENT_ID,
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      id: VALID_CAPTURE_ID,
      supplementary_data: {
        related_ids: {
          order_id: VALID_ORDER_ID,
        },
      },
      amount: { value: '5.00', currency_code: 'GBP' },
    },
    ...overrides,
  })
}

function makeRequest(body: string, headers = VALID_WEBHOOK_HEADERS): NextRequest {
  return new NextRequest('http://localhost/api/webhooks/paypal/table-bookings', {
    method: 'POST',
    headers,
    body,
  })
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('POST /api/webhooks/paypal/table-bookings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.PAYPAL_WEBHOOK_ID = 'test-webhook-id'
  })

  it('returns 401 when PayPal signature verification fails', async () => {
    vi.mocked(gatePayPalWebhook).mockResolvedValueOnce(gateSignatureRejected())
    const mockSupabase = createSupabaseMock()
    vi.mocked(createAdminClient).mockReturnValue(mockSupabase as any)

    const response = await POST(makeRequest(makeCaptureCompletedBody()))

    expect(response.status).toBe(401)
    const json = await response.json()
    expect(json.error).toBe('Invalid signature')
  })

  it('marks booking paid when PAYMENT.CAPTURE.COMPLETED is valid and booking not yet captured', async () => {
    vi.mocked(claimIdempotencyKey).mockResolvedValueOnce({ state: 'claimed' })
    vi.mocked(persistIdempotencyResponse).mockResolvedValueOnce(undefined)

    const mockSupabase = createSupabaseMock({
      existingBooking: {
        id: VALID_BOOKING_ID,
        status: 'pending_payment',
        payment_status: 'pending',
        hold_expires_at: '2099-03-15T00:00:00Z',
        paypal_deposit_order_id: VALID_ORDER_ID,
        paypal_deposit_capture_id: null, // not yet captured
        customer_id: null,
        // What the booking owes; the webhook now checks the capture against it.
        party_size: 1,
        deposit_amount: 5,
      },
    })
    vi.mocked(createAdminClient).mockReturnValue(mockSupabase as any)

    const response = await POST(makeRequest(makeCaptureCompletedBody()))

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.received).toBe(true)

    // Verify the booking update was called with correct fields
    expect(mockSupabase._tbUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_status: 'completed',
        status: 'confirmed',
        payment_method: 'paypal',
        paypal_deposit_capture_id: VALID_CAPTURE_ID,
        deposit_amount_locked: 5,
        hold_expires_at: null,
      }),
    )
  })

  it('returns 200 without reprocessing when idempotency claim returns replay', async () => {
    vi.mocked(claimIdempotencyKey).mockResolvedValueOnce({ state: 'replay', response: null })

    const mockSupabase = createSupabaseMock()
    vi.mocked(createAdminClient).mockReturnValue(mockSupabase as any)

    const response = await POST(makeRequest(makeCaptureCompletedBody()))

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.duplicate).toBe(true)

    // table_bookings should not be touched
    expect(mockSupabase._tbUpdate).not.toHaveBeenCalled()
  })

  it('returns 200 without update when booking already has a capture ID', async () => {
    vi.mocked(claimIdempotencyKey).mockResolvedValueOnce({ state: 'claimed' })
    vi.mocked(persistIdempotencyResponse).mockResolvedValueOnce(undefined)

    const mockSupabase = createSupabaseMock({
      existingBooking: {
        id: VALID_BOOKING_ID,
        status: 'confirmed',
        payment_status: 'completed',
        hold_expires_at: null,
        paypal_deposit_order_id: VALID_ORDER_ID,
        paypal_deposit_capture_id: 'ALREADY-CAPTURED-ID', // already processed
        customer_id: null,
      },
    })
    vi.mocked(createAdminClient).mockReturnValue(mockSupabase as any)

    const response = await POST(makeRequest(makeCaptureCompletedBody()))

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.received).toBe(true)

    // table_bookings update should NOT be called
    expect(mockSupabase._tbUpdate).not.toHaveBeenCalled()
  })

  it('returns 200 and ignores non-CAPTURE.COMPLETED event types', async () => {
    const mockSupabase = createSupabaseMock()
    vi.mocked(createAdminClient).mockReturnValue(mockSupabase as any)

    const body = JSON.stringify({
      id: 'WH-OTHER-EVENT',
      event_type: 'PAYMENT.CAPTURE.DENIED',
      resource: {},
    })

    const response = await POST(makeRequest(body))

    expect(response.status).toBe(200)
    const json = await response.json()
    // Acknowledged with nothing done. It reads `unrouted` rather than `ignored` now: the
    // dispatcher says the event belongs to no domain here, instead of this URL assuming every
    // event is a table booking and quietly dropping the ones that are not.
    expect(json.unrouted).toBe(true)
    expect(mockSupabase._tbUpdate).not.toHaveBeenCalled()
  })
})
