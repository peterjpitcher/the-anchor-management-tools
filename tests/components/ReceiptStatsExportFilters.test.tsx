// The parts of the receipts page around the list: the export form and the filter toolbar.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'react-hot-toast'
import { ReceiptFilters } from '@/app/(authenticated)/receipts/_components/ui/ReceiptFilters'

const mocks = vi.hoisted(() => ({
  routerReplace: vi.fn(),
  search: '',
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.routerReplace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}))

vi.mock('react-hot-toast', () => {
  const toast = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), custom: vi.fn(), dismiss: vi.fn() })
  return { toast, default: toast }
})

const SLOW = { timeout: 10_000 }

function toasted(): unknown[] {
  return (toast as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) => call[0])
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.search = ''
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
})


const FILTERS = {
  status: 'all' as const,
  direction: 'all' as const,
  sourceType: 'all' as const,
  cardMember: '',
  showOnlyOutstanding: true,
  groupByVendor: true,
  missingVendorOnly: false,
  missingExpenseOnly: false,
  completedWithoutReceipt: false,
  search: '',
}

/** The query the filters last navigated to. */
function lastQuery(): URLSearchParams {
  const url = mocks.routerReplace.mock.calls.at(-1)?.[0] as string
  return new URLSearchParams(url.split('?')[1] ?? '')
}

describe('ReceiptFilters', () => {
  it('maps the status switch onto the existing query parameters', () => {
    mocks.search = 'status=pending&page=3'
    render(<ReceiptFilters filters={{ ...FILTERS, status: 'pending' }} availableMonths={[]} availableCardMembers={[]} />)

    // Done: every finished status (`done=1`), "outstanding" off, and the single status cleared.
    fireEvent.click(screen.getByRole('radio', { name: 'Done' }))
    let query = lastQuery()
    expect(query.get('done')).toBe('1')
    expect(query.has('status')).toBe(false)
    expect(query.get('outstanding')).toBe('0')
    // A changed filter starts again from the first page.
    expect(query.has('page')).toBe(false)

    // All: no status, no done, outstanding off.
    fireEvent.click(screen.getByRole('radio', { name: 'All' }))
    query = lastQuery()
    expect(query.has('status')).toBe(false)
    expect(query.has('done')).toBe(false)
    expect(query.get('outstanding')).toBe('0')
  })

  it('clears done when Outstanding is chosen from the Done view', () => {
    mocks.search = 'done=1&outstanding=0'
    render(<ReceiptFilters filters={{ ...FILTERS, doneOnly: true, showOnlyOutstanding: false }} availableMonths={[]} availableCardMembers={[]} />)

    expect(screen.getByRole('radio', { name: 'Done' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByRole('radio', { name: 'Outstanding' }))

    const query = lastQuery()
    expect(query.has('done')).toBe(false)
    expect(query.has('outstanding')).toBe(false)
  })

  it('goes back to the default list for Outstanding, and leaves the completed-without-receipt review', () => {
    mocks.search = 'noReceipt=1'
    render(
      <ReceiptFilters
        filters={{ ...FILTERS, completedWithoutReceipt: true, showOnlyOutstanding: false }}
        availableMonths={[]}
        availableCardMembers={[]}
      />
    )

    // The review is its own view: no segment claims it.
    expect(screen.getAllByRole('radio').filter((radio) => radio.getAttribute('aria-checked') === 'true')).toHaveLength(0)

    fireEvent.click(screen.getByRole('radio', { name: 'Outstanding' }))

    const query = lastQuery()
    expect(query.has('noReceipt')).toBe(false)
    expect(query.has('status')).toBe(false)
    expect(query.has('outstanding')).toBe(false)
  })

  it('marks the segment that is on, and none for a status the switch has no segment for', () => {
    const { unmount } = render(<ReceiptFilters filters={FILTERS} availableMonths={[]} availableCardMembers={[]} />)
    expect(screen.getByRole('radio', { name: 'Outstanding' }).getAttribute('aria-checked')).toBe('true')
    unmount()

    render(<ReceiptFilters filters={{ ...FILTERS, status: 'cant_find' }} availableMonths={[]} availableCardMembers={[]} />)
    expect(screen.getAllByRole('radio').filter((radio) => radio.getAttribute('aria-checked') === 'true')).toHaveLength(0)
  })

  it('counts the filters inside More filters, and Clear starts again', () => {
    mocks.search = 'direction=in&month=2026-09&needsExpense=1'
    render(
      <ReceiptFilters
        filters={{ ...FILTERS, direction: 'in', month: '2026-09', missingExpenseOnly: true, showOnlyOutstanding: false }}
        availableMonths={['2026-09']}
        availableCardMembers={[]}
      />
    )

    // The month sits in the month bar, not in More filters, so only direction and needs count.
    expect(screen.getByRole('button', { name: /More filters/ }).textContent).toContain('2')

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(mocks.routerReplace).toHaveBeenLastCalledWith('/receipts', { scroll: false })
  })

  it('shows no Clear and no count when nothing is filtered', () => {
    render(<ReceiptFilters filters={FILTERS} availableMonths={[]} availableCardMembers={[]} />)

    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
    expect(screen.getByRole('button', { name: /More filters/ }).textContent).toBe('More filters')
  })

  it('shows a bar of months, and clicking one shows that month', () => {
    render(<ReceiptFilters filters={FILTERS} availableMonths={['2026-08', '2026-09']} availableCardMembers={[]} />)

    const months = screen.getByRole('navigation', { name: 'Months' })
    const buttons = within(months).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(['All time', expect.stringMatching(/^Sept? 2026$/), 'Aug 2026'])
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(within(months).getByRole('button', { name: 'Aug 2026' }))
    expect(lastQuery().get('month')).toBe('2026-08')
  })

  it('goes back to every month from All time', () => {
    mocks.search = 'month=2026-09'
    render(<ReceiptFilters filters={{ ...FILTERS, month: '2026-09' }} availableMonths={['2026-09']} availableCardMembers={[]} />)

    const months = screen.getByRole('navigation', { name: 'Months' })
    expect(within(months).getByRole('button', { name: /^Sept? 2026$/ }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(within(months).getByRole('button', { name: 'All time' }))
    expect(lastQuery().has('month')).toBe(false)
  })

  it('offers the needs-vendor and needs-expense filters in the pop-over and writes them as before', async () => {
    render(<ReceiptFilters filters={FILTERS} availableMonths={['2026-09', '2026-08']} availableCardMembers={[]} />)

    fireEvent.click(screen.getByRole('button', { name: /More filters/ }))
    fireEvent.click(await screen.findByLabelText('Needs expense type', {}, SLOW))
    expect(lastQuery().get('needsExpense')).toBe('1')
    // The needs views show every status, which is what the page chooses by itself: not written.
    expect(lastQuery().has('outstanding')).toBe(false)
  })

  it('keeps Group by vendor on the toolbar', () => {
    render(<ReceiptFilters filters={FILTERS} availableMonths={[]} availableCardMembers={[]} />)

    fireEvent.click(screen.getByLabelText('Group by vendor'))
    expect(lastQuery().get('groupByVendor')).toBe('0')
  })

  it('says what the search looks through', () => {
    render(<ReceiptFilters filters={FILTERS} availableMonths={[]} availableCardMembers={[]} />)

    expect(screen.getByPlaceholderText('Description, vendor, note or amount')).toBeTruthy()
  })
})
