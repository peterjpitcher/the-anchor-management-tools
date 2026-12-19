import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import QuoteForm from '@/app/(authenticated)/quotes/_components/QuoteForm'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import type { QuoteWithDetails } from '@/types/invoices'

/**
 * The quote form totals come from calculateInvoiceTotals, the function the server saves with, so
 * the summary on screen matches the saved quote to the penny (the old hand-rolled sum did not
 * round VAT per line, so it could be a penny out).
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => '/quotes/quote-1/edit',
}))

vi.mock('@/app/actions/quotes', () => ({
  createQuote: vi.fn(),
  updateQuote: vi.fn(),
}))

function line(id: string, quantity: number, unitPrice: number, discount: number, vat: number) {
  return {
    id,
    quote_id: 'quote-1',
    description: `Line ${id}`,
    quantity,
    unit_price: unitPrice,
    discount_percentage: discount,
    vat_rate: vat,
    subtotal_amount: 0,
    discount_amount: 0,
    vat_amount: 0,
    total_amount: 0,
    created_at: '2026-09-01T00:00:00.000Z',
  }
}

const quote: QuoteWithDetails = {
  id: 'quote-1',
  quote_number: 'Q-001',
  vendor_id: 'vendor-1',
  quote_date: '2026-09-01',
  valid_until: '2026-10-01',
  status: 'draft',
  quote_discount_percentage: 7.5,
  subtotal_amount: 0,
  discount_amount: 0,
  vat_amount: 0,
  total_amount: 0,
  created_at: '2026-09-01T00:00:00.000Z',
  updated_at: '2026-09-01T00:00:00.000Z',
  line_items: [line('a', 3, 33.33, 12.5, 20), line('b', 1.25, 19.99, 0, 5), line('c', 7, 1.11, 3, 0)],
}

describe('QuoteForm totals', () => {
  it('shows the same subtotal, VAT and total that the server calculates and saves', () => {
    render(
      <QuoteForm
        title="Edit Quote"
        subtitle="Update quote details"
        backButton={{ label: 'Back to Quote Q-001', href: '/quotes/quote-1' }}
        quote={quote}
        vendors={[]}
        catalogItems={[]}
      />
    )

    const expected = calculateInvoiceTotals(quote.line_items ?? [], quote.quote_discount_percentage)

    expect(screen.getByTestId('quote-subtotal')).toHaveTextContent(`£${expected.subtotalBeforeInvoiceDiscount.toFixed(2)}`)
    expect(screen.getByTestId('quote-vat')).toHaveTextContent(`£${expected.vatAmount.toFixed(2)}`)
    expect(screen.getByTestId('quote-total')).toHaveTextContent(`£${expected.totalAmount.toFixed(2)}`)
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled()
  })
})
