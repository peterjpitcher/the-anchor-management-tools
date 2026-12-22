import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The customer list keeps its state in the URL. Page, search and filter changes are a
 * router.replace (the server reads the new page); selection belongs to the rows on screen;
 * customer links carry the list they came from; Edit is a Modal and always sends the email.
 */

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  updateCustomer: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace, refresh: mocks.refresh }),
  usePathname: () => '/customers',
}))
vi.mock('@/app/actions/customers', () => ({
  updateCustomer: mocks.updateCustomer,
  deleteCustomer: vi.fn(),
  updateUpcomingPrivateBookingContacts: vi.fn(),
}))

import CustomersClient from '@/app/(authenticated)/customers/_components/CustomersClient'
import type { CustomersListState } from '@/app/(authenticated)/customers/_shared/list-url'

function customer(i: number) {
  return {
    id: `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`,
    first_name: `Guest${i}`,
    last_name: 'Smith',
    mobile_number: `07700900${String(i).padStart(3, '0')}`,
    email: `guest${i}@example.com`,
    sms_opt_in: true,
    sms_status: 'active',
    created_at: '2026-01-01T10:00:00.000Z',
  }
}

const PAGE_ONE = Array.from({ length: 3 }, (_, i) => customer(i))
const PAGE_TWO = Array.from({ length: 3 }, (_, i) => customer(i + 3))

function data(rows: ReturnType<typeof customer>[]) {
  return {
    customers: rows as never,
    totalCount: 60,
    smsActiveCount: 41,
    smsDeactivatedCount: 7,
    customerPreferences: {},
    customerLabels: {},
    unreadCounts: {},
  }
}

const BASE: CustomersListState = { page: 1, pageSize: 25, search: '', smsFilter: 'all' }

function element(rows = PAGE_ONE, listState: CustomersListState = BASE) {
  return (
    <CustomersClient data={data(rows)} listState={listState} canManageCustomers canDeleteCustomers canSendBulkMessages />
  )
}

/** The desktop table: the phone cards repeat every control. */
function table() {
  return within(screen.getByRole('table'))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.updateCustomer.mockResolvedValue({ success: true, data: PAGE_ONE[0], privateBookingsWithOldContact: [] })
})

describe('customer list URL state', () => {
  it('changes page and filter with router.replace', async () => {
    render(element())

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith('/customers?page=2&size=25', { scroll: false }))

    fireEvent.click(screen.getByRole('radio', { name: 'Deactivated' }))
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenLastCalledWith('/customers?sms=deactivated&size=25', { scroll: false }),
    )
  })

  it('links each customer with the list it came from', () => {
    render(element(PAGE_ONE, { ...BASE, page: 2, search: 'smith' }))

    const link = table().getByRole('link', { name: /Guest0 Smith/ })
    expect(link).toHaveAttribute(
      'href',
      `/customers/${PAGE_ONE[0].id}?returnTo=${encodeURIComponent('/customers?search=smith&page=2&size=25')}`,
    )
  })

  it('names each row control after its customer and has no sort controls', () => {
    render(element())

    expect(table().getByRole('checkbox', { name: 'Select Guest0 Smith' })).toBeInTheDocument()
    expect(table().getByRole('button', { name: 'Edit Guest0 Smith' })).toBeInTheDocument()
    expect(table().getByRole('button', { name: 'Delete Guest0 Smith' })).toBeInTheDocument()
    expect(table().queryByRole('button', { name: /Customer|Contact/ })).not.toBeInTheDocument()
  })

  it('selects the page on screen and clears the selection when the page changes', () => {
    const { rerender } = render(element())

    fireEvent.click(table().getByRole('checkbox', { name: 'Select all customers on this page' }))
    expect(screen.getByText('3 selected on this page')).toBeInTheDocument()

    rerender(element(PAGE_TWO, { ...BASE, page: 2 }))
    expect(screen.queryByText(/selected on this page/)).not.toBeInTheDocument()
    expect(table().getByRole('checkbox', { name: 'Select all customers on this page' })).not.toBeChecked()
  })

  it('edits in a Modal and sends a cleared email so the server removes it', async () => {
    render(element())

    fireEvent.click(table().getByRole('button', { name: 'Edit Guest0 Smith' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit Customer' })
    fireEvent.change(within(dialog).getByLabelText(/Email/), { target: { value: '' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => expect(mocks.updateCustomer).toHaveBeenCalledTimes(1))
    const formData = mocks.updateCustomer.mock.calls[0][1] as FormData
    expect(formData.get('email')).toBe('')
    expect(formData.has('last_name')).toBe(true)
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled())
  })

  it('opens New and Import as their own routes', () => {
    render(element())

    expect(screen.getAllByRole('link', { name: 'New Customer' })[0]).toHaveAttribute('href', '/customers/new')
    expect(screen.getAllByRole('link', { name: 'Import Customers' })[0]).toHaveAttribute('href', '/customers/import')
  })
})

describe('CustomersClient delete permission', () => {
  it('hides Delete for staff without customers:delete', () => {
    render(
      <CustomersClient data={data([customer(0)])} listState={BASE} canManageCustomers canSendBulkMessages />,
    )
    expect(screen.queryAllByRole('button', { name: /^Delete / })).toHaveLength(0)
    expect(screen.getAllByRole('button', { name: /^Edit / }).length).toBeGreaterThan(0)
  })
})
