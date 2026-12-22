import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import QuoteForm from '@/app/(authenticated)/quotes/_components/QuoteForm'
import ConvertQuoteClient from '@/app/(authenticated)/quotes/[id]/convert/ConvertQuoteClient'
import type { QuoteWithDetails } from '@/types/invoices'

/**
 * The edit and convert pages go back to the quote page and name it as that page is titled
 * ("Quote Q-001"). The server pages load the quote first, so the client components always get
 * it. Cancel is a link to the same place.
 */

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
}))

vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({ loading: false, hasPermission: () => true }),
}))

vi.mock('@/app/actions/quotes', () => ({
  createQuote: vi.fn(),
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
  it('names the quote page on the edit page, and Cancel goes to the same place', async () => {
    render(
      <QuoteForm
        title="Edit Quote"
        subtitle="Update quote details"
        backButton={{ label: 'Back to Quote Q-001', href: '/quotes/quote-1' }}
        quote={{ ...quote, status: 'draft' }}
        vendors={[]}
        catalogItems={[]}
      />
    )

    expect((await screen.findAllByRole('button', { name: 'Back to Quote Q-001' })).length).toBeGreaterThan(0)
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/quotes/quote-1')
  })

  it('names the quote page on the convert page, and Cancel goes to the same place', async () => {
    render(<ConvertQuoteClient quote={quote} />)

    expect((await screen.findAllByRole('button', { name: 'Back to Quote Q-001' })).length).toBeGreaterThan(0)
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/quotes/quote-1')
  })
})
