import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import EditQuoteClient from '@/app/(authenticated)/quotes/[id]/edit/EditQuoteClient'
import ConvertQuoteClient from '@/app/(authenticated)/quotes/[id]/convert/ConvertQuoteClient'
import type { QuoteWithDetails } from '@/types/invoices'

/**
 * The edit and convert pages go back to the quote page and name it as that page is titled
 * ("Quote Q-001"). Cancel is a link to the same place. The pages load the quote on the server
 * and hand it to these client forms.
 */

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
}))

vi.mock('@/app/actions/quotes', () => ({
  updateQuote: vi.fn(),
  convertQuoteToInvoice: vi.fn(),
}))

const quote: QuoteWithDetails = {
  id: 'quote-1',
  quote_number: 'Q-001',
  vendor_id: 'vendor-1',
  quote_date: '2026-09-01',
  valid_until: '2026-10-01',
  status: 'accepted',
  quote_discount_percentage: 0,
  subtotal_amount: 100,
  discount_amount: 0,
  vat_amount: 20,
  total_amount: 120,
  created_at: '2026-09-01T00:00:00.000Z',
  updated_at: '2026-09-01T00:00:00.000Z',
  line_items: [],
}

describe('Quote child page back button', () => {
  it('names the quote page on the edit page, and Cancel goes to the same place', () => {
    render(<EditQuoteClient quote={{ ...quote, status: 'draft' }} vendors={[]} catalogItems={[]} />)

    expect(screen.getAllByRole('button', { name: 'Back to Quote Q-001' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/quotes/quote-1')
    expect(screen.queryByText('This quote has already been sent')).not.toBeInTheDocument()
  })

  it('warns that a sent quote has already gone to the customer', () => {
    render(<EditQuoteClient quote={{ ...quote, status: 'sent' }} vendors={[]} catalogItems={[]} />)

    expect(screen.getByText('This quote has already been sent')).toBeInTheDocument()
  })

  it('names the quote page on the convert page, and Cancel goes to the same place', () => {
    render(<ConvertQuoteClient quote={quote} />)

    expect(screen.getAllByRole('button', { name: 'Back to Quote Q-001' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/quotes/quote-1')
  })

  it('states the vendor payment terms on the convert page', () => {
    render(<ConvertQuoteClient quote={{ ...quote, vendor: { id: 'vendor-1', name: 'Acme', payment_terms: 14 } as QuoteWithDetails['vendor'] }} />)

    expect(screen.getByText(/payment due in 14 days/)).toBeInTheDocument()
  })
})
