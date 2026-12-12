import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

/**
 * The expired-link page said links "only work up to the time of the booking". The real expiry is
 * 48 hours after the booking starts (computeManageTokenExpiry), so the sentence was false. It now
 * makes no claim about when.
 */

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/table-bookings/manage-booking', () => ({ getTableManagePreviewByRawToken: vi.fn() }))
vi.mock('@/lib/table-bookings/confirm-token', () => ({
  isAnswerable: () => true,
  hasBookingStarted: () => false,
  lookupConfirmToken: vi.fn(async () => ({ ok: false, reason: 'expired' })),
}))

import ConfirmBookingPage from '@/app/g/[token]/confirm-booking/page'

describe('the expired confirm link page', () => {
  it('does not say links stop at the booking time, and still offers the phone', async () => {
    const page = await ConfirmBookingPage({
      params: Promise.resolve({ token: 'old-token' }),
      searchParams: Promise.resolve({}),
    })
    const { container } = render(page)

    expect(screen.getByRole('heading', { name: 'This link has expired' })).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/up to the time of the booking/i)
    expect(container.textContent).toContain('This link no longer works')
    expect(container.querySelector('a[href^="tel:"]')).not.toBeNull()
  })
})
