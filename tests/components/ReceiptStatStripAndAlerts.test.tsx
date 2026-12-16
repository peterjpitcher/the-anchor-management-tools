// The one-line strip above the Receipts list, and the bar that gathers what needs checking.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ReceiptsClient from '@/app/(authenticated)/receipts/_components/ReceiptsClient'
import { ReceiptAlertsBar } from '@/app/(authenticated)/receipts/_components/ui/ReceiptAlertsBar'
import { ReceiptStatStrip } from '@/app/(authenticated)/receipts/_components/ui/ReceiptStatStrip'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}))

vi.mock('@/app/actions/receipts', () => ({}))
vi.mock('@/app/actions/receipt-ai', () => ({ retryFailedReceiptClassification: vi.fn() }))

vi.mock('@/app/(authenticated)/receipts/_components/ui/ReceiptFilters', () => ({
  ReceiptFilters: () => <div>Receipt filters</div>,
}))
vi.mock('@/app/(authenticated)/receipts/_components/ui/ReceiptList', () => ({
  ReceiptList: () => <div>Receipt list</div>,
}))
vi.mock('@/app/(authenticated)/receipts/_components/ui/CustomerPaymentsToConfirm', () => ({
  CustomerPaymentsToConfirm: ({ items, loadError }: { items: unknown[]; loadError: string | null }) => (
    <div>Payments to confirm: {items.length} {loadError ?? ''}</div>
  ),
}))

function summary(overrides: Record<string, unknown> = {}): any {
  return {
    totals: { pending: 188, completed: 7991, autoCompleted: 0, noReceiptRequired: 701, cantFind: 7 },
    totalsUnavailable: false,
    failedAiJobCount: 0,
    completedWithoutReceipt: 12,
    lastImport: null,
    ...overrides,
  }
}

const FILTERS = {
  status: 'all' as 'all' | 'cant_find',
  direction: 'all' as const,
  sourceType: 'all' as const,
  cardMember: '',
  showOnlyOutstanding: true,
  groupByVendor: false,
  missingVendorOnly: false,
  missingExpenseOnly: false,
  completedWithoutReceipt: false,
  search: '',
}

function renderClient(options: {
  summary?: Record<string, unknown>
  filters?: Partial<typeof FILTERS>
  toConfirm?: { items: unknown[]; loadError: string | null }
  view?: 'confirm' | null
} = {}) {
  return render(
    <ReceiptsClient
      initialData={{
        transactions: [],
        knownVendors: [],
        availableMonths: [],
        pagination: { page: 1, pageSize: 100, total: 0 },
        aiStatus: null,
        summary: summary(options.summary),
      } as any}
      availableCardMembers={[]}
      toConfirm={{ items: [], loadError: null, canConfirm: true, ...options.toConfirm } as any}
      view={options.view ?? null}
      initialFilters={{ ...FILTERS, ...options.filters }}
    />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('the stat strip on the Receipts page', () => {
  it('shows the counts as chips that filter the list', () => {
    renderClient()

    const strip = screen.getByRole('list', { name: 'Receipts summary' })
    expect(within(strip).getByRole('link', { name: /^Outstanding\s*188/ }).getAttribute('href')).toBe('/receipts')
    expect(within(strip).getByRole('link', { name: /^Can't find\s*7/ }).getAttribute('href')).toBe('/receipts?status=cant_find')
    expect(within(strip).getByRole('link', { name: /^Done, no receipt\s*12/ }).getAttribute('href')).toBe('/receipts?noReceipt=1')
    // The lifetime totals and AI spend are not on this page any more.
    expect(screen.queryByText('Completed')).toBeNull()
    expect(screen.queryByText(/AI spend/)).toBeNull()
  })

  it('does not scroll the page: the row stays on one line and scrolls sideways', () => {
    renderClient()

    const strip = screen.getByRole('list', { name: 'Receipts summary' })
    expect(strip.className).toContain('overflow-x-auto')
    expect(strip.className).toContain('flex-nowrap')
  })

  it('shows "?" and never 0 when the counts could not be read', () => {
    renderClient({ summary: { totalsUnavailable: true, completedWithoutReceipt: null } })

    expect(screen.getByRole('link', { name: /^Outstanding\s*\?/ })).toBeTruthy()
    expect(screen.getByRole('link', { name: /^Can't find\s*\?/ })).toBeTruthy()
    expect(screen.getByRole('link', { name: /^Done, no receipt\s*\?/ })).toBeTruthy()
  })

  it('marks the chip the list is filtered by, with aria-current', () => {
    renderClient({ filters: { status: 'cant_find' } })

    expect(screen.getByRole('link', { name: /^Can't find/ }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('link', { name: /^Outstanding/ }).getAttribute('aria-current')).toBeNull()
  })

  it('marks Outstanding on the default list and Done, no receipt on that review', () => {
    const { unmount } = renderClient()
    expect(screen.getByRole('link', { name: /^Outstanding/ }).getAttribute('aria-current')).toBe('true')
    unmount()

    renderClient({ filters: { completedWithoutReceipt: true, showOnlyOutstanding: false } })
    expect(screen.getByRole('link', { name: /^Done, no receipt/ }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('link', { name: /^Outstanding/ }).getAttribute('aria-current')).toBeNull()
  })

  it('hides To confirm when there is nothing to confirm', () => {
    renderClient()

    expect(screen.queryByRole('link', { name: /To confirm/ })).toBeNull()
  })

  it('shows To confirm with its count when there are payments waiting, and opens them in place of the list', () => {
    const toConfirm = { items: [{ id: 'a' }, { id: 'b' }], loadError: null }
    const { unmount } = renderClient({ toConfirm })

    const chip = screen.getByRole('link', { name: /^To confirm\s*2/ })
    expect(chip.getAttribute('href')).toBe('/receipts?view=confirm')
    expect(screen.getByText('Receipt list')).toBeTruthy()
    unmount()

    renderClient({ toConfirm, view: 'confirm' })
    expect(screen.getByText('Payments to confirm: 2')).toBeTruthy()
    expect(screen.queryByText('Receipt list')).toBeNull()
    expect(screen.getByRole('link', { name: /^To confirm/ }).getAttribute('aria-current')).toBe('true')
  })

  it('shows To confirm as "?" in a danger tone when the list could not be loaded', () => {
    renderClient({ toConfirm: { items: [], loadError: 'The customer payments to confirm could not be loaded.' } })

    const chip = screen.getByRole('link', { name: /^To confirm\s*\?/ })
    expect(chip.className).toContain('text-danger-fg')
  })

  it('falls back to the list when view=confirm is asked for and nothing is waiting', () => {
    renderClient({ view: 'confirm' })

    expect(screen.getByText('Receipt list')).toBeTruthy()
    expect(screen.queryByText(/Payments to confirm/)).toBeNull()
  })
})

describe('ReceiptStatStrip', () => {
  it('renders a chip with no href as a plain figure, not a control', () => {
    render(<ReceiptStatStrip chips={[{ id: 'a', label: 'Completed', value: 5 }]} label="Totals" />)

    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.getByText('5')).toBeTruthy()
  })
})

describe('the alerts bar', () => {
  const aiStatus = { failed: 2, failedForGood: 0, payrollChecks: 1 } as any

  it('renders nothing when there is nothing to say', () => {
    const { container } = render(<ReceiptAlertsBar summary={summary({ completedWithoutReceipt: 0 })} aiStatus={null} />)

    expect(container.innerHTML).toBe('')
  })

  it('counts what needs checking and reveals each alert only on Show', () => {
    render(<ReceiptAlertsBar summary={summary({ failedAiJobCount: 3, completedWithoutReceipt: 12 })} aiStatus={aiStatus} />)

    // Failed jobs, completed without a receipt, failed AI transactions, possible wages.
    expect(screen.getByText('4 things need checking')).toBeTruthy()
    expect(screen.queryByText('3 AI classification jobs failed')).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Show' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)

    expect(screen.getByText('3 AI classification jobs failed')).toBeTruthy()
    expect(screen.getByText('12 completed transactions have no receipt and no reason')).toBeTruthy()
    expect(screen.getByText('Some transactions could not be classified')).toBeTruthy()
    expect(screen.getByText('Possible wage payments to check')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Review Them' }).getAttribute('href')).toBe('/receipts?noReceipt=1')

    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    expect(screen.queryByText('3 AI classification jobs failed')).toBeNull()
  })

  it('says "1 thing needs checking" for one', () => {
    render(<ReceiptAlertsBar summary={summary({ completedWithoutReceipt: 1 })} aiStatus={null} />)

    expect(screen.getByText('1 thing needs checking')).toBeTruthy()
  })

  it('keeps "the counts could not be loaded" on screen without Show, and out of the count', () => {
    render(<ReceiptAlertsBar summary={summary({ totalsUnavailable: true, completedWithoutReceipt: 0 })} aiStatus={null} />)

    expect(screen.getByText('The transaction counts could not be loaded')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Show' })).toBeNull()
    expect(screen.queryByText(/need checking|needs checking/)).toBeNull()
  })

  it('says where the count starts when a lock date is set', () => {
    render(<ReceiptAlertsBar summary={summary({ completedWithoutReceiptAfter: '2025-12-31' })} aiStatus={null} />)

    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    expect(screen.getByText(/Transactions on or before the lock date, 31\/12\/2025, are not counted\./)).toBeTruthy()
  })
})
