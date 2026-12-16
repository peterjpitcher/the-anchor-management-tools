// The Types & Terms page (L15 part C): each type shows what it takes off, in words. Types are made up.
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const { listVoucherTypes, getTermsVersions } = vi.hoisted(() => ({ listVoucherTypes: vi.fn(), getTermsVersions: vi.fn() }))

vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/vouchers/types',
}))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn().mockResolvedValue(true) }))
vi.mock('@/app/actions/vouchers', () => ({ listVoucherTypes, getTermsVersions }))

import VoucherTypesPage from '@/app/(authenticated)/vouchers/types/page'
import { mapVoucherTypeRow } from '@/types/vouchers'

const row = (id: string, offer: Record<string, unknown>, printed = true) =>
  mapVoucherTypeRow({
    id,
    display_title: `Type ${id}`,
    cover_title: id,
    value_pence: 600,
    requires_booking: false,
    alcohol: false,
    entitlement_html: '<p>Made-up entitlement</p>',
    hero: null,
    copy: null,
    sort_order: 1,
    active: true,
    discount_kind: 'fixed',
    percent_off: null,
    digital_only: false,
    till_product_ids: [],
    till_category_codes: ['mains'],
    till_weekdays: [],
    till_time_from: null,
    till_time_to: null,
    till_rules_text: 'Only on: Mains. Any day, any time.',
    till_offer_kind: null,
    till_offer_percent: null,
    till_offer_max_items: null,
    till_extra_with_category_codes: [],
    till_extra_product_ids: [],
    till_rules_printed: printed,
    slip_text: null,
    created_at: '2026-12-15T00:00:00.000Z',
    updated_at: '2026-12-15T00:00:00.000Z',
    ...offer,
  })

describe('the voucher types page', () => {
  it('shows the words a type prints on its slip', async () => {
    listVoucherTypes.mockResolvedValue({ success: true, data: [row('worded', { slip_text: '£10 towards food from our menu.' })] })
    getTermsVersions.mockResolvedValue({ success: true, data: [] })

    render(await VoucherTypesPage())

    expect(screen.getByTestId('slip-text-worded').textContent).toBe('Words on the printed slip: £10 towards food from our menu.')
  })

  it('shows what each type takes off in words, and when its rules are not printed', async () => {
    listVoucherTypes.mockResolvedValue({
      success: true,
      data: [
        row('plain', {}),
        row('free', { till_offer_kind: 'free', till_offer_max_items: 1, till_extra_with_category_codes: ['gin'], till_extra_product_ids: ['0c000000-0000-4000-8000-000000000002'] }, false),
        row('pct', { till_offer_kind: 'percent', till_offer_percent: 20, till_offer_max_items: 6 }),
      ],
    })
    getTermsVersions.mockResolvedValue({ success: true, data: [] })

    render(await VoucherTypesPage())

    expect(screen.getByTestId('till-offer-plain').textContent).toBe('What it takes off: Its value, as printed.')
    expect(screen.getByTestId('till-offer-free').textContent).toContain('1 item free, with a mixer')
    expect(screen.getByTestId('till-offer-free').textContent).toContain('not printed on the card or in the email')
    expect(screen.getByTestId('till-offer-pct').textContent).toBe('What it takes off: 20% off up to 6 items')
    // A type with no short line says it cannot be made at the till or printed on a slip.
    expect(screen.getByTestId('slip-text-plain').textContent).toContain('This voucher cannot be made at the till or printed on a slip.')
    // The words of the rules are still shown here, whatever is printed.
    expect(screen.getByTestId('till-rules-free').textContent).toContain('Only on: Mains.')
  })
})
