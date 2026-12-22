import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * PayPal says the stored order is paid, but the booking has not recorded the deposit yet. The
 * recording step can still refuse it (a wrong amount, a lapsed hold), so the page must not tell
 * the guest the booking is confirmed until the database says the deposit is in.
 */

const rows = vi.hoisted(() => ({ reads: [] as Array<Record<string, unknown>> }))

const supabaseStub = {
  from(table: string) {
    return {
      select: () => ({
        eq: () => ({
          single: async () => ({
            data: table === 'table_bookings' ? (rows.reads.shift() ?? null) : null,
            error: null,
          }),
          maybeSingle: async () => ({
            data: table === 'customers' ? { first_name: 'Sam' } : null,
            error: null,
          }),
        }),
      }),
    }
  },
}

vi.mock('@paypal/react-paypal-js', () => ({
  PayPalScriptProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PayPalButtons: () => <div data-testid="paypal-buttons" />,
}))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => supabaseStub }))
vi.mock('@/lib/guest/token-throttle', () => ({ checkGuestTokenThrottle: async () => ({ allowed: true }) }))
vi.mock('@/lib/table-bookings/bookings', () => ({
  getTablePaymentPreviewByRawToken: async () => ({
    state: 'ready',
    tableBookingId: 'booking-1',
    customerId: 'customer-1',
    bookingReference: 'TB-2026-0042',
    totalAmount: 70,
    currency: 'GBP',
    partySize: 7,
    holdExpiresAt: '2099-01-01T18:00:00.000Z',
  }),
  loadChristmasFoodDeadline: async () => ({ closesAtIso: null, cutoffDays: 7 }),
}))
vi.mock('@/lib/table-bookings/deposit-order', () => ({
  ensureTableDepositOrder: async () => ({ ok: false, reason: 'order_completed', orderId: 'ORDER-PAID' }),
}))
vi.mock('@/lib/table-bookings/deposit-pay-steps', () => ({
  afterDepositPayResponse: vi.fn(),
  recordDepositPayStep: vi.fn(),
  reportDepositCaptureOutcome: vi.fn(),
  reportDepositPayLinkBlocked: vi.fn(),
  reportDepositPaySetupFailed: vi.fn(),
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))

const PENDING = { payment_status: 'pending', status: 'pending_payment', paypal_deposit_order_id: 'ORDER-PAID' }

async function renderPage(): Promise<void> {
  const { default: TablePaymentPage } = await import('@/app/g/[token]/table-payment/page')
  render(
    await TablePaymentPage({
      params: Promise.resolve({ token: 'raw-token' }),
      searchParams: Promise.resolve({}),
    }),
  )
}

beforeEach(() => {
  rows.reads = []
})

describe('table-payment page, PayPal order paid but not yet recorded', () => {
  it('says the payment is being checked, never that the booking is confirmed', async () => {
    rows.reads = [PENDING, { payment_status: 'pending', status: 'pending_payment' }]

    await renderPage()

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Payment received')
    expect(screen.getByText('Being checked')).toBeInTheDocument()
    expect(screen.getByText(/You don't need to pay again\./)).toBeInTheDocument()
    expect(screen.queryByText(/confirmed/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Deposit received')).not.toBeInTheDocument()
    expect(screen.queryByTestId('paypal-buttons')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Call 01753 682707' })).toHaveAttribute(
      'href',
      expect.stringMatching(/^tel:/),
    )
  })

  it('shows the confirmed screen when the deposit was recorded while PayPal was asked', async () => {
    rows.reads = [PENDING, { payment_status: 'completed', status: 'confirmed' }]

    await renderPage()

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Deposit received')
    expect(screen.getByText('Thanks. Your deposit is paid and your booking is confirmed.')).toBeInTheDocument()
  })
})
