import { beforeEach, describe, expect, it, vi } from 'vitest'

const paypal = vi.hoisted(() => ({
  getPayPalOrder: vi.fn(),
  createInlinePayPalOrder: vi.fn(),
}))

vi.mock('@/lib/paypal', () => ({
  getPayPalOrder: paypal.getPayPalOrder,
  createInlinePayPalOrder: paypal.createInlinePayPalOrder,
  isPayPalOrderNotFoundError: () => false,
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/payments/paypal-payer-prefill', () => ({ loadPayPalPayerPrefill: async () => null }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { ensureTableDepositOrder } from '@/lib/table-bookings/deposit-order'

type Update = { payload: Record<string, unknown>; filters: Array<[string, unknown]> }

function makeSupabase(): { client: any; updates: Update[] } {
  const updates: Update[] = []
  const client = {
    from: () => ({
      update: (payload: Record<string, unknown>) => {
        const entry: Update = { payload, filters: [] }
        updates.push(entry)
        const chain = {
          eq(column: string, value: unknown) {
            entry.filters.push([column, value])
            return chain
          },
          then(resolve: (value: { error: null }) => unknown) {
            return Promise.resolve({ error: null }).then(resolve)
          },
        }
        return chain
      },
    }),
  }
  return { client, updates }
}

const INPUT = {
  bookingId: 'booking-1',
  amount: 50,
  currency: 'GBP',
  partySize: 10,
  customerId: 'customer-1',
  contactEmail: null,
}

beforeEach(() => {
  paypal.getPayPalOrder.mockReset()
  paypal.createInlinePayPalOrder.mockReset()
  paypal.createInlinePayPalOrder.mockResolvedValue({ orderId: 'ORDER-NEW' })
})

describe('ensureTableDepositOrder: saving a new order', () => {
  it('clears the sweep marks left by a dead order when it stores the replacement', async () => {
    paypal.getPayPalOrder.mockResolvedValue({
      status: 'VOIDED',
      purchase_units: [{ amount: { currency_code: 'GBP', value: '50.00' } }],
    })
    const { client, updates } = makeSupabase()

    const result = await ensureTableDepositOrder(client, { ...INPUT, existingOrderId: 'ORDER-DEAD' })

    expect(result).toEqual({ ok: true, orderId: 'ORDER-NEW', created: true })
    const persist = updates.find((u) => u.payload.paypal_deposit_order_id === 'ORDER-NEW')
    expect(persist?.payload).toEqual({
      paypal_deposit_order_id: 'ORDER-NEW',
      paypal_deposit_order_closed_at: null,
      paypal_deposit_checked_at: null,
    })
  })

  it('clears the sweep marks on a first order too', async () => {
    const { client, updates } = makeSupabase()

    await ensureTableDepositOrder(client, { ...INPUT, existingOrderId: null })

    expect(updates).toHaveLength(1)
    expect(updates[0].payload).toMatchObject({
      paypal_deposit_order_id: 'ORDER-NEW',
      paypal_deposit_order_closed_at: null,
      paypal_deposit_checked_at: null,
    })
  })

  it('reuses a usable stored order without touching the booking', async () => {
    paypal.getPayPalOrder.mockResolvedValue({
      status: 'CREATED',
      purchase_units: [{ amount: { currency_code: 'GBP', value: '50.00' } }],
    })
    const { client, updates } = makeSupabase()

    const result = await ensureTableDepositOrder(client, { ...INPUT, existingOrderId: 'ORDER-LIVE' })

    expect(result).toEqual({ ok: true, orderId: 'ORDER-LIVE', created: false })
    expect(updates).toHaveLength(0)
    expect(paypal.createInlinePayPalOrder).not.toHaveBeenCalled()
  })
})
