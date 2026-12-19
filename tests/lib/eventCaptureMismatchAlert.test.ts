import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bookings review, 19 December 2026: when PayPal had taken an event ticket payment that did not
 * match the booking (amount or reference), the capture route answered "blocked" to the guest and
 * told nobody. A person is now told, through alertEventPaymentNeedsAPerson.
 */

const alertMoneyNeedsAPerson = vi.fn()
vi.mock('@/lib/money-alerts', () => ({
  alertMoneyNeedsAPerson: (...args: unknown[]) => alertMoneyNeedsAPerson(...args),
  formatPounds: (amount: number | null) => (amount === null ? 'an unknown amount' : `£${amount.toFixed(2)}`),
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { alertEventPaymentNeedsAPerson } from '@/lib/events/payment-alerts'

function supabase() {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'update', 'in', 'is']) chain[m] = () => chain
  chain.maybeSingle = async () => ({ data: { event_id: 'ev-1', events: { name: 'Quiz Night' } }, error: null })
  ;(chain as { then?: unknown }).then = (resolve: (value: unknown) => void) => resolve({ data: null, error: null })
  return { from: () => chain } as never
}

beforeEach(() => {
  vi.clearAllMocks()
  alertMoneyNeedsAPerson.mockResolvedValue({ sent: true, duplicate: false })
})

describe('a captured event payment that does not match its booking', () => {
  it('tells a person what was taken and why it was not recorded', async () => {
    await alertEventPaymentNeedsAPerson(supabase(), {
      bookingId: 'eb-1',
      kind: 'captured_not_matching',
      reason: 'capture_amount_mismatch',
      amount: 12,
      orderId: 'O-1',
      captureId: 'C-1',
      source: 'event payment capture',
    })

    expect(alertMoneyNeedsAPerson).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      domain: 'event_bookings',
      kind: 'captured_not_matching',
      title: 'PayPal took £12.00 for an event booking that it does not match',
      summary: expect.stringContaining('the amount taken does not match what the booking owes'),
    }))
  })

  it('is raised by the capture path before it answers "blocked"', () => {
    const source = readFileSync(resolve(__dirname, '../../src/lib/events/event-payments.ts'), 'utf8')
    const start = source.indexOf('async function captureEventPayPalOrderFromPreview(')
    const body = source.slice(start, source.indexOf("'confirm_event_paypal_payment_v01'", start))
    const capture = body.indexOf('capturePayPalPayment(')
    const alert = body.indexOf("kind: 'captured_not_matching'")
    const blocked = body.indexOf('return { state: \'blocked\', reason: capturedMismatch }')
    expect(capture).toBeGreaterThan(0)
    expect(alert).toBeGreaterThan(capture)
    expect(blocked).toBeGreaterThan(alert)
  })
})
