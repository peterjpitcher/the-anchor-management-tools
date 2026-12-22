import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The table deposit webhook used to record whatever PayPal named: any amount, any currency, any
 * booking, and it stamped the payment time as "now" (bookings review, 19 December 2026). It now
 * runs the same checks as the browser capture and the sweeps (recordTableDepositCapture).
 */

const reportPaymentAlert = vi.fn()
const claimIdempotencyKey = vi.fn()
const logAuditEvent = vi.fn()
const sendTableBookingDepositCapturedNotifications = vi.fn()

vi.mock('@/lib/cron/alerting', () => ({ reportPaymentAlert: (...args: unknown[]) => reportPaymentAlert(...args) }))
vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: (...args: unknown[]) => claimIdempotencyKey(...args),
  computeIdempotencyRequestHash: () => 'hash',
  persistIdempotencyResponse: vi.fn().mockResolvedValue(undefined),
  releaseIdempotencyClaim: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: (...args: unknown[]) => logAuditEvent(...args) }))
vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  getAppUrl: () => 'https://management.example.test',
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/table-bookings/paypal-deposit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/paypal-deposit')>()),
  sendTableBookingDepositCapturedNotifications: (...args: unknown[]) => sendTableBookingDepositCapturedNotifications(...args),
}))
const settleDepositOnClosedBooking = vi.fn()
vi.mock('@/lib/table-bookings/late-deposit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/table-bookings/late-deposit')>()),
  settleDepositOnClosedBooking: (...args: unknown[]) => settleDepositOnClosedBooking(...args),
}))

const { handleDepositCaptureCompleted } = await import('@/lib/paypal-domains/table-bookings')

const BOOKING_ID = '22222222-2222-4222-8222-222222222222'

type Row = Record<string, unknown>

/**
 * `byOrder` answers the lookup by order id, `byId` the lookup by booking id, `afterUpdate` the
 * re-read after a guarded write. `updateChanges` says whether the guarded write changed a row.
 */
function db(opts: { byOrder?: Row | null; byId?: Row | null; afterUpdate?: Row | null; updateChanges?: boolean }) {
  const updates: Row[] = []
  const client = {
    from: () => {
      let op: 'select' | 'update' = 'select'
      let lookup: 'order' | 'id' | null = null
      const chain: Record<string, unknown> = {}
      chain.select = () => chain
      chain.is = () => chain
      chain.not = () => chain
      chain.update = (values: Row) => {
        op = 'update'
        updates.push(values)
        return chain
      }
      chain.eq = (column: string) => {
        if (op === 'select' && lookup === null) lookup = column === 'paypal_deposit_order_id' ? 'order' : 'id'
        return chain
      }
      chain.maybeSingle = async () => {
        if (op === 'update') return { data: opts.updateChanges === false ? null : { id: BOOKING_ID }, error: null }
        if (lookup === 'order') return { data: opts.byOrder ?? null, error: null }
        // A read by id after a write that changed nothing is the race re-read.
        if (updates.length > 0) return { data: opts.afterUpdate ?? null, error: null }
        return { data: opts.byId ?? null, error: null }
      }
      return chain
    },
  }
  return { client: client as never, updates }
}

function booking(overrides: Row = {}): Row {
  return {
    id: BOOKING_ID,
    booking_reference: 'TB-2',
    customer_id: 'cust-2',
    status: 'pending_payment',
    payment_status: 'pending',
    hold_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    paypal_deposit_order_id: 'ORDER-2',
    paypal_deposit_capture_id: null,
    party_size: 8,
    deposit_amount: 80,
    deposit_amount_locked: null,
    deposit_waived: false,
    booking_type: null,
    christmas_diner_count: null,
    ...overrides,
  }
}

function event(resource: Row = {}) {
  return {
    id: 'WH-2',
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      id: 'CAP-2',
      amount: { value: '80.00', currency_code: 'GBP' },
      create_time: '2026-12-18T20:15:00Z',
      supplementary_data: { related_ids: { order_id: 'ORDER-2' } },
      ...resource,
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  reportPaymentAlert.mockResolvedValue({ sent: true })
  claimIdempotencyKey.mockResolvedValue({ state: 'claimed' })
  logAuditEvent.mockResolvedValue(undefined)
  sendTableBookingDepositCapturedNotifications.mockResolvedValue({ confirmationChannel: 'email' })
})

describe('table deposit webhook checks', () => {
  it('records a capture that passes, stamped with when PayPal took it', async () => {
    const { client, updates } = db({ byOrder: booking() })

    await handleDepositCaptureCompleted(client, event(), BOOKING_ID)

    expect(updates[0]).toMatchObject({
      status: 'confirmed',
      deposit_amount_locked: 80,
      confirmed_at: '2026-12-18T20:15:00Z',
      card_capture_completed_at: '2026-12-18T20:15:00Z',
    })
    expect(sendTableBookingDepositCapturedNotifications).toHaveBeenCalledTimes(1)
  })

  it('refuses a capture for a different amount than the booking owes, and tells a person', async () => {
    const { client, updates } = db({ byOrder: booking() })

    await handleDepositCaptureCompleted(client, event({ amount: { value: '50.00', currency_code: 'GBP' } }), BOOKING_ID)

    expect(updates.filter((u) => 'paypal_deposit_capture_id' in u)).toEqual([])
    expect(reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(reportPaymentAlert.mock.calls[0][0].title).toMatch(/does not match its booking/)
    expect(sendTableBookingDepositCapturedNotifications).not.toHaveBeenCalled()
  })

  it('refuses a capture that is not in pounds', async () => {
    const { client, updates } = db({ byOrder: booking() })

    await handleDepositCaptureCompleted(client, event({ amount: { value: '80.00', currency_code: 'USD' } }), BOOKING_ID)

    expect(updates.filter((u) => 'paypal_deposit_capture_id' in u)).toEqual([])
    expect(reportPaymentAlert.mock.calls[0][0].title).toMatch(/wrong currency/)
  })

  it('refuses a capture whose custom_id names a different booking', async () => {
    const { client, updates } = db({ byOrder: booking() })

    await handleDepositCaptureCompleted(client, event({ custom_id: 'another-booking' }), BOOKING_ID)

    expect(updates.filter((u) => 'paypal_deposit_capture_id' in u)).toEqual([])
    expect(reportPaymentAlert.mock.calls[0][0].title).toMatch(/names a different booking/)
  })

  it('tells a person when no booking holds the order, rather than acknowledging silently', async () => {
    const { client, updates } = db({ byOrder: null, byId: booking({ paypal_deposit_order_id: 'ORDER-NEWER' }) })

    await handleDepositCaptureCompleted(client, event(), BOOKING_ID)

    expect(updates).toEqual([])
    expect(reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(reportPaymentAlert.mock.calls[0][0].summary).toMatch(/no longer the one stored on this table booking/)
  })

  it('treats a write that changed nothing because the browser recorded this capture first as done', async () => {
    const { client } = db({
      byOrder: booking(),
      updateChanges: false,
      afterUpdate: { status: 'confirmed', paypal_deposit_capture_id: 'CAP-2' },
    })

    await handleDepositCaptureCompleted(client, event(), BOOKING_ID)

    expect(reportPaymentAlert).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'payment.captured' }))
    expect(sendTableBookingDepositCapturedNotifications).not.toHaveBeenCalled()
  })

  it('alerts when a booking already paid is paid a second time', async () => {
    const { client } = db({ byOrder: booking({ paypal_deposit_capture_id: 'CAP-FIRST', payment_status: 'completed', status: 'confirmed' }) })

    await handleDepositCaptureCompleted(client, event(), BOOKING_ID)

    expect(reportPaymentAlert.mock.calls[0][0].title).toMatch(/paid twice/)
  })
})
