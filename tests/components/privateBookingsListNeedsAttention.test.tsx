import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

/**
 * The bookings list answers "what needs me today": a Needs Attention filter with a count, each
 * row's next step, and filters kept in the address so Back from a booking returns to the same view.
 */

const router = vi.hoisted(() => ({ refresh: () => {}, push: () => {}, replace: () => {} }))
const address = vi.hoisted(() => ({ params: new URLSearchParams() }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/private-bookings',
  useSearchParams: () => address.params,
}))

vi.mock('@/app/actions/privateBookingActions', () => ({
  deletePrivateBooking: vi.fn(),
  cancelPrivateBooking: vi.fn(),
  extendBookingHold: vi.fn(),
  getCancellationPreview: vi.fn(async () => ({})),
}))

const fetchPrivateBookings = vi.fn()
vi.mock('@/app/actions/private-bookings-dashboard', () => ({
  fetchPrivateBookings: (...args: unknown[]) => fetchPrivateBookings(...args),
}))

vi.mock('@/contexts/PermissionContext', () => ({ usePermissions: () => ({ hasPermission: () => false }) }))

import PrivateBookingsClient from '@/app/(authenticated)/private-bookings/_components/PrivateBookingsClient'
import { DEFAULT_LIST_FILTERS, serialiseListFilters } from '@/app/(authenticated)/private-bookings/_shared/list-filters'
import type { PrivateBookingDashboardItem } from '@/app/actions/private-bookings-dashboard'

function row(id: string, name: string, next: PrivateBookingDashboardItem['next_step'], overrides: Record<string, unknown> = {}): PrivateBookingDashboardItem {
  return {
    id,
    customer_id: null,
    customer_name: name,
    event_date: '2026-12-20',
    start_time: '18:00:00',
    guest_count: 30,
    status: 'draft',
    deposit_status: 'Not Required',
    next_step: next,
    ...overrides,
  } as unknown as PrivateBookingDashboardItem
}

const staffRow = row('b1', 'Sam Staffwait', { key: 'send_contract', headline: 'Send the contract', waitingOn: 'staff' })
const customerRow = row('b2', 'Cora Customerwait', { key: 'awaiting_deposit', headline: 'Waiting for the customer to pay the deposit', waitingOn: 'customer' })

const permissions = { hasCreatePermission: true, hasDeletePermission: false, hasEditPermission: true }

/** What the server does: it renders the page for the address, so the filters and the address agree. */
function renderList(props: Partial<React.ComponentProps<typeof PrivateBookingsClient>> = {}) {
  if (props.initialFilters) address.params = new URLSearchParams(serialiseListFilters(props.initialFilters))
  return render(
    <PrivateBookingsClient
      permissions={permissions}
      initialBookings={[staffRow, customerRow]}
      initialTotalCount={45}
      initialAttentionCount={37}
      pageSize={20}
      {...props}
    />,
  )
}

describe('the bookings list: needs attention', () => {
  let replaceState: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    address.params = new URLSearchParams()
    fetchPrivateBookings.mockReset()
    fetchPrivateBookings.mockResolvedValue({ success: true, data: [staffRow], totalCount: 37, attentionCount: 37 })
    replaceState = vi.spyOn(window.history, 'replaceState')
  })

  const lastUrl = (): string => String(replaceState.mock.calls.at(-1)?.[2])

  it('shows the total count beside the status filters, not the count on this page', () => {
    renderList()
    const chip = screen.getByRole('button', { name: /Needs Attention/ })
    expect(chip).toHaveTextContent('37')
    expect(chip).toHaveAttribute('aria-pressed', 'false')
    // Two rows on screen, 45 bookings in the list, 37 needing attention.
    expect(screen.getByText('Bookings (45)')).toBeInTheDocument()
    // The status filter opens on Active (draft and confirmed), with All last.
    const statusRadios = within(screen.getByRole('radiogroup', { name: 'Status' })).getAllByRole('radio')
    expect(statusRadios.map((radio) => radio.textContent)).toEqual([
      'Active', 'Draft', 'Confirmed', 'Completed', 'Cancelled', 'All',
    ])
    expect(statusRadios[0]).toBeChecked()
  })

  it('shows each live row\'s next step as one line, whoever it is waiting on', () => {
    renderList()
    // Rows render in a desktop table and again as phone cards.
    expect(screen.getAllByText('Send the contract').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Waiting for the customer to pay the deposit').length).toBeGreaterThan(0)
  })

  it('shows a cancelled booking that still owes a refund as "Process the refund", and says nothing for one owed nothing', () => {
    const owes = row('b3', 'Rae Refundowed', { key: 'refund_owed', headline: 'Process the refund', waitingOn: 'staff' }, { status: 'cancelled' })
    const nothing = row('b4', 'Nan Nothingowed', { key: 'cancelled', headline: 'Nothing to do', waitingOn: 'nobody' }, { status: 'cancelled' })
    renderList({ initialBookings: [owes, nothing], initialTotalCount: 2 })
    expect(screen.getAllByText('Process the refund').length).toBeGreaterThan(0)
    expect(screen.queryByText('Nothing to do')).toBeNull()
  })

  it('shows no count when it could not be worked out, rather than a wrong one', () => {
    renderList({ initialAttentionCount: null })
    expect(screen.getByRole('button', { name: 'Needs Attention' })).toBeInTheDocument()
  })

  it('pressing it asks for the staff and manager bookings from page 1 and puts it in the address', async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByRole('button', { name: /Needs Attention/ }))
    await waitFor(() => expect(fetchPrivateBookings).toHaveBeenCalledTimes(1))
    expect(fetchPrivateBookings).toHaveBeenCalledWith(expect.objectContaining({ needsAttention: true, page: 1, pageSize: 20 }))
    expect(lastUrl()).toMatch(/\?attention=1$/)
    await waitFor(() => expect(screen.getByRole('button', { name: /Needs Attention/ })).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByText('Bookings (37)')).toBeInTheDocument()
  })

  it('choosing a status afterwards leaves it, and the address follows', async () => {
    const user = userEvent.setup()
    renderList({ initialFilters: { ...DEFAULT_LIST_FILTERS, needsAttention: true } })
    expect(screen.getByRole('button', { name: /Needs Attention/ })).toHaveAttribute('aria-pressed', 'true')
    await user.click(within(screen.getByRole('radiogroup', { name: 'Status' })).getByRole('radio', { name: 'Draft' }))
    await waitFor(() => expect(fetchPrivateBookings).toHaveBeenCalled())
    expect(fetchPrivateBookings).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'draft', needsAttention: false, page: 1 }))
    expect(lastUrl()).toMatch(/\?status=draft$/)
  })

  it('keeps the page, status and date in the address', async () => {
    const user = userEvent.setup()
    renderList({ initialFilters: { ...DEFAULT_LIST_FILTERS, status: 'confirmed' } })
    expect(within(screen.getByRole('radiogroup', { name: 'Status' })).getByRole('radio', { name: 'Confirmed' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(fetchPrivateBookings).toHaveBeenCalled())
    expect(fetchPrivateBookings).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'confirmed', page: 2 }))
    expect(lastUrl()).toMatch(/\?status=confirmed&page=2$/)
  })

  it('arriving by Back with an address that asks for other filters than the page was rendered with fetches them', async () => {
    address.params = new URLSearchParams('status=draft&date=all&page=2')
    renderList()
    await waitFor(() => expect(fetchPrivateBookings).toHaveBeenCalledTimes(1))
    expect(fetchPrivateBookings).toHaveBeenCalledWith(expect.objectContaining({ status: 'draft', dateFilter: 'all', page: 2, needsAttention: false }))
    await waitFor(() => expect(within(screen.getByRole('radiogroup', { name: 'Status' })).getByRole('radio', { name: 'Draft' })).toBeChecked())
  })

  it('an address that matches what was rendered fetches nothing', () => {
    renderList({ initialFilters: { ...DEFAULT_LIST_FILTERS, status: 'confirmed' } })
    expect(fetchPrivateBookings).not.toHaveBeenCalled()
  })

  it('choosing Completed shows completed bookings at any date, without touching the date filter', async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(within(screen.getByRole('radiogroup', { name: 'Status' })).getByRole('radio', { name: 'Completed' }))
    await waitFor(() => expect(fetchPrivateBookings).toHaveBeenCalled())
    expect(fetchPrivateBookings).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'completed', dateFilter: 'all', page: 1 }))
    expect(lastUrl()).toMatch(/\?status=completed$/)
  })

  it('a search looks across every status and date, so a cancelled booking is found from the opening view', async () => {
    const user = userEvent.setup()
    renderList()
    await user.type(screen.getByPlaceholderText('Name, email, phone or event'), 'greg')
    await waitFor(() => expect(fetchPrivateBookings).toHaveBeenCalled())
    expect(fetchPrivateBookings).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'greg', status: 'all', dateFilter: 'all', needsAttention: false }))
    expect(screen.getByText(/Searching every booking/)).toBeInTheDocument()
    expect(lastUrl()).toMatch(/\?search=greg$/)
  })

  it('choosing a status during a search ends the search, and never fetches the old search again', async () => {
    const user = userEvent.setup()
    renderList()
    await user.type(screen.getByPlaceholderText('Name, email, phone or event'), 'greg')
    await waitFor(() => expect(fetchPrivateBookings).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'greg' })))
    const callsBefore = fetchPrivateBookings.mock.calls.length
    await user.click(within(screen.getByRole('radiogroup', { name: 'Status' })).getByRole('radio', { name: 'Completed' }))
    await waitFor(() => expect(fetchPrivateBookings.mock.calls.length).toBeGreaterThan(callsBefore))
    await new Promise((resolve) => setTimeout(resolve, 400))
    const after = fetchPrivateBookings.mock.calls.slice(callsBefore).map((call) => call[0] as { search: string; status: string })
    expect(after.every((options) => options.search === '')).toBe(true)
    expect(after.at(-1)).toMatchObject({ status: 'completed', search: '' })
    expect(lastUrl()).toMatch(/\?status=completed$/)
  })

  it('has no Hide button and clears the old browser-only hidden list', () => {
    window.localStorage.setItem('pb_hidden_cancelled_ids', JSON.stringify(['b3']))
    const cancelled = row('b3', 'Cass Cancelled', null, { status: 'cancelled' })
    renderList({ initialBookings: [cancelled], initialTotalCount: 1 })
    expect(screen.getAllByText('Cass Cancelled').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull()
    expect(window.localStorage.getItem('pb_hidden_cancelled_ids')).toBeNull()
  })

  it('only offers Clear filters once a filter is on', () => {
    renderList()
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
  })

  it('says so when nothing needs attention, rather than "no bookings yet"', () => {
    renderList({ initialBookings: [], initialTotalCount: 0, initialAttentionCount: 0, initialFilters: { ...DEFAULT_LIST_FILTERS, needsAttention: true } })
    expect(screen.getByText('Nothing needs attention')).toBeInTheDocument()
  })
})
