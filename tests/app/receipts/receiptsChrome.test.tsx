import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ReceiptsPageChrome } from '@/app/(authenticated)/receipts/_components/ReceiptsPageChrome'
import type { ReceiptsView } from '@/app/(authenticated)/receipts/_shared/nav'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/receipts',
  useSearchParams: () => new URLSearchParams(),
}))

function renderChrome(view: ReceiptsView): void {
  render(
    <ReceiptsPageChrome subtitle="Test" navState={{ view }} canManage>
      <p>content</p>
    </ReceiptsPageChrome>,
  )
}

describe('ReceiptsPageChrome', () => {
  it.each(['monthly', 'bank-balance', 'pnl'] as const)('marks Reports active and shows the switch on %s', (view) => {
    renderChrome(view)

    const switchNav = screen.getByRole('navigation', { name: 'Reports' })
    const links = Array.from(switchNav.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')])
    expect(links).toEqual([
      ['Monthly', '/receipts/monthly'],
      ['Bank balance', '/receipts/bank-balance'],
      ['Business health', '/receipts/pnl'],
    ])

    const current = { monthly: 'Monthly', 'bank-balance': 'Bank balance', pnl: 'Business health' }[view]
    expect(switchNav.querySelector('[aria-current="page"]')).toHaveTextContent(current)
    expect(switchNav.querySelectorAll('[aria-current="page"]')).toHaveLength(1)

    const tabs = within(screen.getByRole('tablist', { name: 'Section navigation' }))
    const selected = tabs.getAllByRole('tab').filter((tab) => tab.getAttribute('aria-selected') === 'true')
    expect(selected.map((tab) => tab.textContent)).toEqual(['Reports'])
    expect(tabs.getByRole('tab', { name: 'Reports' })).toHaveAttribute('href', '/receipts/monthly')
  })

  it.each(['workspace', 'rules', 'vendors', 'bulk'] as const)('has no Reports switch on %s', (view) => {
    renderChrome(view)

    expect(screen.queryByRole('navigation', { name: 'Reports' })).toBeNull()
  })
})
