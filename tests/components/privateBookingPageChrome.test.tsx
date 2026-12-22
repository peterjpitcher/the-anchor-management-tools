import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * The page contract for private bookings (docs/standards/UI_UX.md): every booking tab shows the
 * customer's name, the tab row is the shared PB_DETAIL_NAV, the contract opens from the header
 * rather than a tab, there are no breadcrumbs, and the list shows the section's tab row. A failed
 * load of the list is an error, never an empty list.
 */

let pathname = '/private-bookings/booking-1'
// One router for every render, as Next gives: the pages key their effects on it.
const router = vi.hoisted(() => ({ refresh: () => {}, push: () => {}, replace: () => {} }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/app/actions/privateBookingActions', () => ({
  getPrivateBooking: vi.fn(async () => ({})),
  updateBookingStatus: vi.fn(),
  recordDepositPayment: vi.fn(),
  recordFinalPayment: vi.fn(),
  addBookingItem: vi.fn(),
  updateBookingItem: vi.fn(),
  deleteBookingItem: vi.fn(),
  reorderBookingItems: vi.fn(),
  getVenueSpaces: vi.fn(async () => ({ data: [] })),
  getCateringPackages: vi.fn(async () => ({ data: [] })),
  getVendors: vi.fn(async () => ({ data: [] })),
  applyBookingDiscount: vi.fn(),
  cancelPrivateBooking: vi.fn(),
  addPrivateBookingNote: vi.fn(),
  createDepositPaymentOrder: vi.fn(),
  captureDepositPayment: vi.fn(),
  resendCalendarInvite: vi.fn(),
  getBookingPortalLink: vi.fn(),
  sendDepositPaymentLink: vi.fn(),
  editPrivateBookingPayment: vi.fn(),
  deletePrivateBookingPayment: vi.fn(),
  getCancellationPreview: vi.fn(async () => ({})),
  getCompletionPreview: vi.fn(async () => ({})),
  sendBookingContract: vi.fn(),
  confirmPrivateBookingDeposit: vi.fn(),
  deletePrivateBooking: vi.fn(),
  extendBookingHold: vi.fn(),
  getBookingDeleteEligibility: vi.fn(async () => ({ canDelete: true, sentCount: 0, scheduledCount: 0 })),
}))

vi.mock('@/app/actions/privateBookingInvoice', () => ({
  generatePrivateBookingInvoice: vi.fn(),
  previewPrivateBookingInvoice: vi.fn(),
  retryPrivateBookingInvoiceEmail: vi.fn(),
  cancelPrivateBookingInvoice: vi.fn(),
}))

vi.mock('@/app/actions/privateBookingWorkflow', () => ({
  listDeductions: vi.fn(async () => ({ data: [] })),
  proposeDeduction: vi.fn(),
  recordDeductionDiscussion: vi.fn(),
  decideDeduction: vi.fn(),
  listBookingSuppliers: vi.fn(async () => ({ data: [] })),
  addBookingSupplier: vi.fn(),
  updateBookingSupplier: vi.fn(),
  setSupplierStatus: vi.fn(),
  setWaiverStatus: vi.fn(),
  uploadSignedWaiver: vi.fn(),
  setRiskStatus: vi.fn(),
  lockBookingRecord: vi.fn(),
  unlockBookingRecord: vi.fn(),
  logComplaint: vi.fn(),
  updateComplaint: vi.fn(),
  listComplaints: vi.fn(async () => ({ data: [] })),
}))

vi.mock('@/app/actions/refundActions', () => ({ getRefundHistory: vi.fn(async () => ({ data: [] })) }))
vi.mock('@/app/actions/privateBookingExtras', () => ({}))
vi.mock('@/app/actions/privateBookingReceipt', () => ({}))
vi.mock('@/app/actions/invoices', () => ({ getLineItemCatalog: vi.fn() }))
vi.mock('@/components/features/invoices/RefundDialog', () => ({ RefundDialog: () => null }))
vi.mock('@/components/features/invoices/RefundHistoryTable', () => ({ RefundHistoryTable: () => null }))

const fetchPrivateBookings = vi.fn()
vi.mock('@/app/actions/private-bookings-dashboard', () => ({
  fetchPrivateBookings: (...args: unknown[]) => fetchPrivateBookings(...args),
}))

const grantedPermissions = new Set<string>()
vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({
    hasPermission: (module: string, action: string) => grantedPermissions.has(`${module}:${action}`),
  }),
}))

import PrivateBookingDetailClient from '@/app/(authenticated)/private-bookings/[id]/PrivateBookingDetailClient'
import PrivateBookingsClient from '@/app/(authenticated)/private-bookings/_components/PrivateBookingsClient'

const booking = {
  id: 'booking-1',
  customer_id: null,
  customer_name: 'Jane Doe',
  customer_full_name: 'Jane Doe',
  customer_first_name: 'Jane',
  contact_phone: '+441234567890',
  contact_email: null,
  event_date: '2026-11-14',
  start_time: '18:00:00',
  end_time: '23:00:00',
  event_type: 'Birthday party',
  guest_count: 30,
  status: 'draft',
  deposit_amount: 0,
  total_amount: 0,
  items: [],
  payments: [],
  audit_trail: [],
  invoice_id: null,
  contract_version: 0,
  created_at: '2026-09-01T10:00:00Z',
  updated_at: '2026-09-01T10:00:00Z',
} as unknown as PrivateBookingWithDetails

const permissions = {
  canEdit: true,
  canDelete: false,
  canManageDeposits: false,
  canSendSms: true,
  canManageSpaces: false,
  canManageCatering: false,
  canManageVendors: false,
  canEditPayments: false,
  canRefund: false,
  canInvoice: false,
  canViewPricing: true,
}

describe('private booking detail page chrome', () => {
  beforeEach(() => {
    pathname = '/private-bookings/booking-1'
  })

  it('titles the page with the customer, uses the shared tab row and opens the contract from the header', async () => {
    render(
      <PrivateBookingDetailClient
        bookingId="booking-1"
        initialBooking={booking}
        permissions={permissions}
        paymentHistory={[]}
        depositRefunds={[]}
      />,
    )

    expect(screen.getAllByRole('heading', { level: 1, name: 'Jane Doe' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Overview',
      'Messages',
    ])
    // Sending a message is the Messages tab, so no button on the page repeats it.
    expect(
      screen.queryAllByRole('link').filter((link) => link.getAttribute('href') === '/private-bookings/booking-1/messages'),
    ).toEqual([])
    // Header actions render in the desktop header and again in the phone nav row. Edit is a
    // secondary link to the edit page.
    expect(screen.getAllByRole('link', { name: 'Edit' })[0]).toHaveAttribute('href', '/private-bookings/booking-1/edit')
    expect(screen.queryByRole('navigation', { name: 'Breadcrumbs' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Back to Private Bookings' }).length).toBeGreaterThan(0)
    for (const title of ['Event Details', 'Booking Items', 'Financial Summary', 'Quick Actions', 'Booking Information', 'Audit Trail']) {
      expect(screen.getByRole('heading', { level: 3, name: title })).toBeInTheDocument()
    }
    // The workflow panels finish loading without throwing.
    await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Suppliers' })).toBeInTheDocument())

    // With Change Status and Edit there are more than three actions, so Share Link and Open
    // Contract sit in the labelled More menu; Open Contract opens the contract in a new tab.
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const user = userEvent.setup()
    await user.click(screen.getAllByRole('button', { name: 'More' })[0])
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Open Contract' }))
    expect(open).toHaveBeenCalledWith('/private-bookings/booking-1/contract', '_blank', 'noopener,noreferrer')
    open.mockRestore()
  })

  it('shows no prices, totals or money sections to staff without pricing access', async () => {
    const pricedItem = {
      id: 'item-1', booking_id: 'booking-1', item_type: 'other', description: 'Balloon arch', quantity: 1,
      unit_price: 0, line_total: 0, created_at: '2026-09-01T10:00:00Z',
    }
    render(
      <PrivateBookingDetailClient
        bookingId="booking-1"
        initialBooking={{ ...booking, pricing_hidden: true, items: [pricedItem] } as unknown as PrivateBookingWithDetails}
        permissions={{ ...permissions, canViewPricing: false }}
        paymentHistory={[]}
        depositRefunds={[]}
      />,
    )

    expect(screen.getByRole('heading', { level: 3, name: 'Booking Items' })).toBeInTheDocument()
    expect(screen.getByText('Balloon arch')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 3, name: 'Financial Summary' })).not.toBeInTheDocument()
    expect(screen.queryByText(/£0\.00/)).not.toBeInTheDocument()
    // Adding or editing a line means setting its price, so neither is offered.
    expect(screen.queryByRole('button', { name: 'Add Item' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit item' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Suppliers' })).toBeInTheDocument())
  })

  it('keeps the cancellation questions out of the live status alert', async () => {
    render(
      <PrivateBookingDetailClient
        bookingId="booking-1"
        initialBooking={booking}
        permissions={permissions}
        paymentHistory={[]}
        depositRefunds={[]}
      />,
    )

    // Header actions render in the desktop header and again in the phone nav row.
    fireEvent.click(screen.getAllByRole('button', { name: 'Change Status' })[0])
    const changeTo = await screen.findByRole('group', { name: 'Change To' })
    fireEvent.click(within(changeTo).getByRole('radio', { name: 'Cancelled' }))

    const channel = await screen.findByLabelText('How was the cancellation received?')
    const alert = screen.getByRole('status')
    expect(alert).toHaveTextContent('Cancel Booking')
    // A live region announces its content; the fields that follow it must not sit inside it.
    expect(alert).not.toContainElement(channel)
    expect(within(alert).queryByRole('combobox')).not.toBeInTheDocument()
    expect(within(alert).queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('shows a deposit as refunded, and stops offering a refund, as soon as the page reloads its data', () => {
    // RefundDialog calls router.refresh() after a refund, which hands this component new props and
    // keeps its state. The refund figures therefore have to come from the props.
    const paidBooking = {
      ...booking,
      deposit_amount: 250,
      deposit_paid_date: '2026-09-14T15:16:40Z',
      deposit_payment_method: 'paypal',
    } as unknown as PrivateBookingWithDetails
    const refundPermissions = { ...permissions, canRefund: true, canViewPricing: true }
    const deposit = { id: 'deposit', type: 'deposit', amount: 250, method: 'paypal', date: '2026-09-14' } as const

    const { rerender } = render(
      <PrivateBookingDetailClient
        bookingId="booking-1"
        initialBooking={paidBooking}
        permissions={refundPermissions}
        paymentHistory={[deposit]}
        depositRefunds={[]}
      />,
    )
    expect(screen.getByRole('button', { name: 'Process Refund' })).toBeInTheDocument()
    expect(screen.queryByText('Refunded')).not.toBeInTheDocument()

    rerender(
      <PrivateBookingDetailClient
        bookingId="booking-1"
        initialBooking={paidBooking}
        permissions={refundPermissions}
        paymentHistory={[deposit]}
        depositRefunds={[{ id: 'refund-1', type: 'refund', amount: 250, method: 'paypal', date: '2026-10-01', status: 'completed' }]}
      />,
    )
    expect(screen.getByText('Refunded')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Process Refund' })).not.toBeInTheDocument()
    expect(screen.getByText(/Deposit refund/).parentElement).toHaveTextContent('-£250.00')
  })

  it('keeps the same title and tab row when the booking cannot be loaded', async () => {
    render(
      <PrivateBookingDetailClient
        bookingId="booking-1"
        initialBooking={null}
        permissions={permissions}
        paymentHistory={[]}
        depositRefunds={[]}
        initialError="We could not load this booking."
      />,
    )

    // With no booking the page fetches it again; the header is the same while it does.
    expect(screen.getAllByRole('heading', { level: 1, name: 'Private Booking' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    expect(await screen.findByText('We could not load this booking.')).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 1, name: 'Private Booking' }).length).toBeGreaterThan(0)
  })
})

describe('private bookings list page chrome', () => {
  beforeEach(() => {
    pathname = '/private-bookings'
    grantedPermissions.clear()
    fetchPrivateBookings.mockReset()
  })

  it('shows the section tab row and puts New Booking in the header', () => {
    grantedPermissions.add('reports:view')
    grantedPermissions.add('private_bookings:view_sms_queue')
    grantedPermissions.add('private_bookings:manage_catering')
    render(
      <PrivateBookingsClient
        permissions={{ hasCreatePermission: true, hasDeletePermission: false, hasEditPermission: true }}
        initialBookings={[]}
        initialTotalCount={0}
        pageSize={20}
      />,
    )

    const sectionTabs = screen.getAllByRole('tab').filter((tab) => tab.tagName === 'A').map((tab) => tab.textContent)
    expect(sectionTabs).toEqual(['Bookings', 'Calendar', 'SMS Queue', 'Reports', 'Settings'])
    // One tab row: the status filter is a Segmented (a radio group), not a second row of tabs.
    expect(screen.getAllByRole('tab').every((tab) => tab.tagName === 'A')).toBe(true)
    const statusFilter = screen.getByRole('radiogroup', { name: 'Status' })
    expect(within(statusFilter).getAllByRole('radio').map((radio) => radio.textContent)).toEqual([
      'Active',
      'Draft',
      'Confirmed',
      'Completed',
      'Cancelled',
      'All',
    ])
    // No quick links repeating the Settings tab.
    for (const name of ['Manage Spaces', 'Catering Options', 'Preferred Vendors']) {
      expect(screen.queryByRole('link', { name })).not.toBeInTheDocument()
    }
    expect(screen.getAllByRole('link', { name: 'New Booking' })[0]).toHaveAttribute('href', '/private-bookings/new')
    // The opening view is the active list, so an empty one says so.
    expect(screen.getByText('No active bookings')).toBeInTheDocument()
  })

  it('hides the tabs a person cannot open', () => {
    render(
      <PrivateBookingsClient
        permissions={{ hasCreatePermission: false, hasDeletePermission: false, hasEditPermission: false }}
        initialBookings={[]}
        initialTotalCount={0}
        pageSize={20}
      />,
    )

    const sectionTabs = screen.getAllByRole('tab').filter((tab) => tab.tagName === 'A').map((tab) => tab.textContent)
    // No settings tab they can use either, so Settings is hidden rather than a dead end.
    expect(sectionTabs).toEqual(['Bookings', 'Calendar'])
    expect(screen.queryByRole('link', { name: 'New Booking' })).not.toBeInTheDocument()
  })

  it('shows a failed load as an error, never as an empty list', () => {
    render(
      <PrivateBookingsClient
        permissions={{ hasCreatePermission: true, hasDeletePermission: false, hasEditPermission: true }}
        initialBookings={[]}
        initialTotalCount={0}
        pageSize={20}
        initialError="Failed to load private bookings."
      />,
    )

    expect(screen.getByText('Failed to load private bookings.')).toBeInTheDocument()
    expect(screen.queryByText('No active bookings')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeInTheDocument()
  })
})
