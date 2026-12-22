import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CustomerDetailPageData } from '@/app/(authenticated)/customers/[id]/_lib/load-customer-detail'

/**
 * The customer page (owner, 7 December 2026, rebuilt as a server page on 19 December 2026).
 *
 * The page checks permissions and loads everything on the server, then hands each block to its
 * own client island. These tests render the server page's output and hold it to: the customer's
 * own details on the page, every contact control the old cards carried, details ahead of the
 * message thread in the markup (what a phone shows first), labels for everyone with the editor
 * only for staff who may edit, Delete and Merge Into… in the header, the merged notice and a
 * safe back link.
 */

const state = vi.hoisted(() => ({
  permissions: new Set<string>(),
  data: null as unknown,
  push: vi.fn(),
}))
const actions = vi.hoisted(() => ({
  toggleCustomerSmsOptIn: vi.fn(async () => ({ success: true })),
  toggleCustomerWhatsAppOptIn: vi.fn(async () => ({ success: true })),
  deleteCustomer: vi.fn(async () => ({ success: true })),
  loadCustomerDetail: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
  redirect: (href: string) => {
    throw new Error(`NEXT_REDIRECT ${href}`)
  },
  useRouter: () => ({ push: state.push, replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => '/customers/cust-1',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(async (module: string, action: string) => state.permissions.has(`${module}.${action}`)),
}))
vi.mock('@/app/(authenticated)/customers/[id]/_lib/load-customer-detail', () => ({
  BOOKINGS_PER_TYPE: 50,
  loadCustomerDetail: actions.loadCustomerDetail,
}))
vi.mock('@/app/actions/customerSmsActions', () => ({
  toggleCustomerSmsOptIn: actions.toggleCustomerSmsOptIn,
  toggleCustomerWhatsAppOptIn: actions.toggleCustomerWhatsAppOptIn,
  exportCustomerConsentAudit: vi.fn(async () => ({ error: 'not under test' })),
}))
vi.mock('@/app/actions/customers', () => ({
  updateCustomer: vi.fn(),
  updateCustomerNotes: vi.fn(),
  deleteCustomer: actions.deleteCustomer,
}))
vi.mock('@/app/actions/customerEmailActions', () => ({ sendCustomerEmail: vi.fn() }))
vi.mock('@/app/actions/emailSuppressionActions', () => ({
  getCustomerEmailBlock: vi.fn(async () => ({ error: 'no' })),
  clearCustomerEmailBlock: vi.fn(),
}))
// The thread streams in from its own async server component; not under test here.
vi.mock('@/app/(authenticated)/customers/[id]/_components/CustomerMessagesSection', () => ({
  CustomerMessagesSection: () => <div data-testid="message-thread" />,
}))
vi.mock('@/components/features/customers/CustomerLabelSelector', () => ({
  CustomerLabelSelector: (props: { canEdit?: boolean }) => (
    <div data-testid="label-selector" data-can-edit={String(Boolean(props.canEdit))} />
  ),
}))
vi.mock('@/components/features/customers/MergeCustomerDialog', () => ({ MergeCustomerDialog: () => null }))
vi.mock('@/components/features/customers/UpdateBookingContactsModal', () => ({
  UpdateBookingContactsModal: () => null,
}))

import CustomerPage from '@/app/(authenticated)/customers/[id]/page'

const BASE_CUSTOMER: CustomerDetailPageData['customer'] = {
  id: 'cust-1',
  firstName: 'Lovedeep',
  lastName: 'Vaid',
  email: 'lovedeep@example.com',
  mobileNumber: '+447700900123',
  createdAt: '2026-03-14T12:00:00.000Z',
  smsOptIn: true,
  smsDeliveryFailures: 2,
  lastSmsFailureReason: null,
  lastSuccessfulSmsAt: null,
  smsDeactivatedAt: null,
  smsDeactivationReason: null,
  whatsappOptIn: false,
  whatsappStatus: 'opted_out',
  whatsappDeliveryFailures: 0,
  lastWhatsappFailureReason: null,
  lastSuccessfulWhatsappAt: null,
  lastWhatsappInboundAt: null,
  internalNotes: 'Likes the window table',
  mergedIntoCustomerId: null,
}

function buildData(overrides: Partial<CustomerDetailPageData> = {}): CustomerDetailPageData {
  return {
    customer: { ...BASE_CUSTOMER },
    mergedInto: null,
    bookings: { table: [], event: [], private: [], parking: [] },
    bookingLoad: {
      showingAll: false,
      perTypeLimit: 50,
      loaded: { table: 0, event: 0, private: 0, parking: 0 },
      total: { table: 0, event: 0, private: 0, parking: 0 },
      errors: [],
    },
    categoryPreferences: [],
    smsStats: { totalMessages: 12, deliveredMessages: 11, failedMessages: 1, deliveryRate: '92' },
    labelAssignments: [],
    availableLabels: [],
    labelsError: null,
    consentAudit: [],
    consentAuditError: null,
    emailBlock: {
      email: 'lovedeep@example.com',
      suppressed: false,
      suppressionReason: null,
      emailStatus: 'valid',
      deactivatedAt: null,
      deliveryFailures: 0,
      lastFailureReason: null,
      marketingOptIn: true,
      marketingOptedOutAt: null,
    },
    ...overrides,
  }
}

const ALL_PERMISSIONS = [
  'customers.view',
  'customers.manage',
  'customers.delete',
  'customers.manage_contact_preferences',
  'customers.manage_whatsapp_opt_in',
  'customers.view_contact_preferences',
  'messages.view',
  'messages.send_transactional',
]

async function renderPage(searchParams: Record<string, string> = {}) {
  const element = await CustomerPage({
    params: Promise.resolve({ id: 'cust-1' }),
    searchParams: Promise.resolve(searchParams),
  })
  render(element)
  return screen.findByRole('heading', { name: 'Customer Details' })
}

describe('customer page: server checks and loading', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.permissions = new Set(ALL_PERMISSIONS)
    actions.loadCustomerDetail.mockImplementation(async () => buildData())
  })

  it('sends staff without customers view to the unauthorised page before loading anything', async () => {
    state.permissions = new Set(['messages.view'])
    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT /unauthorized')
    expect(actions.loadCustomerDetail).not.toHaveBeenCalled()
  })

  it('answers a missing customer with the 404, not an error', async () => {
    actions.loadCustomerDetail.mockResolvedValueOnce(null)
    await expect(renderPage()).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('lets a load fault reach the error boundary rather than calling it not found', async () => {
    actions.loadCustomerDetail.mockRejectedValueOnce(new Error('Failed to load customer: timeout'))
    await expect(renderPage()).rejects.toThrow('Failed to load customer: timeout')
  })

  it('asks for the full label list only when the editor is shown', async () => {
    await renderPage()
    expect(actions.loadCustomerDetail).toHaveBeenCalledWith(
      'cust-1',
      expect.objectContaining({
        showAllBookings: false,
        permissions: expect.objectContaining({ canEditLabels: true, canViewMessages: true }),
      })
    )

    cleanup()
    vi.clearAllMocks()
    state.permissions = new Set(['customers.view'])
    await renderPage()
    expect(actions.loadCustomerDetail).toHaveBeenCalledWith(
      'cust-1',
      expect.objectContaining({ permissions: expect.objectContaining({ canEditLabels: false }) })
    )
  })
})

describe('customer page: details and contact preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.permissions = new Set(ALL_PERMISSIONS)
    actions.loadCustomerDetail.mockImplementation(async () => buildData())
  })

  it('shows the name, mobile, email and the date they became a customer on the page itself', async () => {
    const heading = await renderPage()
    const details = within(heading.closest('div')!.parentElement!.parentElement as HTMLElement)

    expect(details.getByText('Lovedeep Vaid')).toBeInTheDocument()
    expect(details.getByText('+447700900123')).toBeInTheDocument()
    expect(details.getByText('lovedeep@example.com')).toBeInTheDocument()
    expect(details.getByText('14 Mar 2026')).toBeInTheDocument()
  })

  it('says so when the customer has no email, and offers no Email Customer button', async () => {
    actions.loadCustomerDetail.mockImplementation(async () =>
      buildData({ customer: { ...BASE_CUSTOMER, email: null }, emailBlock: null })
    )
    await renderPage()

    expect(screen.getByText('No email')).toBeInTheDocument()
    expect(screen.getByText('No Email Address')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Email Customer' })).not.toBeInTheDocument()
  })

  it('shows the marketing email state without opening the email pop-up', async () => {
    await renderPage()

    expect(screen.getByText('Marketing Email Opted In')).toBeInTheDocument()
    expect(screen.getByText('valid')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows an unsubscribed customer and a blocked address', async () => {
    const data = buildData()
    data.emailBlock = {
      ...data.emailBlock!,
      marketingOptIn: false,
      marketingOptedOutAt: '2026-11-28T10:00:00.000Z',
      suppressed: true,
      suppressionReason: 'bounce',
      emailStatus: 'bounced',
      deliveryFailures: 1,
    }
    actions.loadCustomerDetail.mockImplementation(async () => data)
    await renderPage()

    expect(screen.getByText('Marketing Email Unsubscribed')).toBeInTheDocument()
    expect(screen.getByText(/Email to this address is blocked \(bounce\)/)).toBeInTheDocument()
    expect(screen.getByText(/1 failed send\b/)).toBeInTheDocument()
  })

  it('keeps every SMS and WhatsApp control the separate cards carried', async () => {
    await renderPage()

    const sms = within(screen.getByRole('region', { name: 'SMS' }))
    expect(sms.getByText('SMS Active')).toBeInTheDocument()
    expect(sms.getByText('2 failed deliveries')).toBeInTheDocument()
    expect(sms.getByText('Delivery Rate')).toBeInTheDocument()
    expect(sms.getByText('92%')).toBeInTheDocument()
    fireEvent.click(sms.getByRole('button', { name: 'Deactivate SMS' }))
    await waitFor(() => expect(actions.toggleCustomerSmsOptIn).toHaveBeenCalledWith('cust-1', false))
    expect(await sms.findByText('SMS Inactive')).toBeInTheDocument()

    const whatsApp = within(screen.getByRole('region', { name: 'WhatsApp' }))
    expect(whatsApp.getByText('WhatsApp Inactive')).toBeInTheDocument()
    expect(whatsApp.getByText('opted_out')).toBeInTheDocument()
    expect(whatsApp.getByText('Last inbound')).toBeInTheDocument()
    fireEvent.click(whatsApp.getByRole('button', { name: 'Activate WhatsApp' }))
    await waitFor(() => expect(actions.toggleCustomerWhatsAppOptIn).toHaveBeenCalledWith('cust-1', true))
    expect(await whatsApp.findByText('WhatsApp Active')).toBeInTheDocument()
  })

  it('hides the switches, Edit Details and the header actions from someone who may only look', async () => {
    state.permissions = new Set(['customers.view', 'customers.view_contact_preferences'])
    await renderPage()

    expect(screen.queryByRole('button', { name: 'Edit Details' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Deactivate SMS' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Activate WhatsApp' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Merge Into…' })).not.toBeInTheDocument()
    expect(screen.getByText('lovedeep@example.com')).toBeInTheDocument()
  })

  it('shows no email line to a role that may not read contact preferences', async () => {
    // The live Deputy role holds customers view without view_contact_preferences.
    state.permissions = new Set(['customers.view', 'customers.manage'])
    await renderPage()

    expect(screen.queryByRole('region', { name: 'Email' })).not.toBeInTheDocument()
    expect(screen.queryByText('Email status not available')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'SMS' })).toBeInTheDocument()
  })

  it('opens the edit form from the details card with the saved values in it', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }))

    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByLabelText('First Name')).toHaveValue('Lovedeep')
    expect(dialog.getByLabelText('Email')).toHaveValue('lovedeep@example.com')
    expect(dialog.getByLabelText('Mobile Number')).toHaveAttribute('placeholder', '07700 900123')
  })

  it('puts details and notes ahead of the message thread, which is what a phone shows first', async () => {
    const heading = await renderPage()
    const thread = screen.getByTestId('message-thread')
    const notes = screen.getByText('Likes the window table')
    const preferences = screen.getByRole('heading', { name: 'Contact Preferences' })

    expect(heading.compareDocumentPosition(thread) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(notes.compareDocumentPosition(thread) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(thread.compareDocumentPosition(preferences) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders no message thread at all for staff without messages view', async () => {
    state.permissions = new Set(['customers.view', 'customers.manage'])
    await renderPage()

    expect(screen.queryByTestId('message-thread')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Messages' })).not.toBeInTheDocument()
  })

  it('keeps the booking counts by type that the removed snapshot card showed', async () => {
    await renderPage()

    expect(screen.queryByText('Booking Snapshot')).not.toBeInTheDocument()
    const byType = within(screen.getByRole('heading', { name: 'By type' }).parentElement as HTMLElement)
    for (const label of ['Event bookings', 'Table bookings', 'Private bookings', 'Parking bookings']) {
      expect(byType.getByText(label)).toBeInTheDocument()
    }
    expect(screen.getByText('Behaviour Signals')).toBeInTheDocument()
  })
})

describe('customer page: labels', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    actions.loadCustomerDetail.mockImplementation(async () =>
      buildData({
        labelAssignments: [
          {
            id: 'assign-1',
            customer_id: 'cust-1',
            label_id: 'label-1',
            assigned_at: '2026-01-01T00:00:00.000Z',
            auto_assigned: false,
            label: {
              id: 'label-1',
              name: 'Regular',
              color: '#123456',
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
            },
          },
        ],
      })
    )
  })

  it('gives staff with customers edit the label editor', async () => {
    state.permissions = new Set(['customers.view', 'customers.edit'])
    await renderPage()
    expect(screen.getByTestId('label-selector')).toHaveAttribute('data-can-edit', 'true')
  })

  it('shows everyone else the labels read-only', async () => {
    state.permissions = new Set(['customers.view'])
    await renderPage()
    expect(screen.queryByTestId('label-selector')).not.toBeInTheDocument()
    expect(screen.getByText('Regular')).toBeInTheDocument()
  })
})

describe('customer page: header actions, merged notice and back link', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.permissions = new Set(ALL_PERMISSIONS)
    actions.loadCustomerDetail.mockImplementation(async () => buildData())
  })

  it('labels the merge action in Title Case with a real ellipsis', async () => {
    await renderPage()
    // PageLayout draws the header actions for desktop and for phones.
    expect(screen.getAllByRole('button', { name: 'Merge Into…' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Merge into...' })).not.toBeInTheDocument()
  })

  it('deletes with the list wording and returns to the customer list', async () => {
    await renderPage()
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])

    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText('Delete Customer')).toBeInTheDocument()
    expect(dialog.getByText(/Delete Lovedeep Vaid\? Their name, phone number/)).toBeInTheDocument()
    expect(dialog.getByText('This cannot be undone.')).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(actions.deleteCustomer).toHaveBeenCalledWith('cust-1'))
    await waitFor(() => expect(state.push).toHaveBeenCalledWith('/customers'))
  })

  it('says when the record was merged and links to the customer it went into', async () => {
    actions.loadCustomerDetail.mockImplementation(async () =>
      buildData({
        customer: { ...BASE_CUSTOMER, mergedIntoCustomerId: 'cust-2' },
        mergedInto: { id: 'cust-2', name: 'Lovedeep Vaid-Smith' },
      })
    )
    await renderPage()

    expect(screen.getByText('Merged into Lovedeep Vaid-Smith')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Lovedeep Vaid-Smith' })).toHaveAttribute('href', '/customers/cust-2')
  })

  it('goes back to the list page it came from, and never off the customer section', async () => {
    await renderPage({ returnTo: '/customers?page=3&search=vaid' })
    fireEvent.click(screen.getAllByRole('button', { name: /Back to Customers/ })[0])
    expect(state.push).toHaveBeenCalledWith('/customers?page=3&search=vaid')
  })

  it('ignores a returnTo outside /customers', async () => {
    await renderPage({ returnTo: '//evil.example/customers' })
    fireEvent.click(screen.getAllByRole('button', { name: /Back to Customers/ })[0])
    expect(state.push).toHaveBeenCalledWith('/customers')
  })

  it('offers Show All Bookings when a type was cut to its most recent bookings', async () => {
    const data = buildData()
    data.bookingLoad = {
      ...data.bookingLoad,
      total: { ...data.bookingLoad.total, table: 80 },
      loaded: { ...data.bookingLoad.loaded, table: 50 },
    }
    actions.loadCustomerDetail.mockImplementation(async () => data)
    await renderPage({ returnTo: '/customers?page=2' })

    expect(screen.getByRole('link', { name: 'Show All Bookings' })).toHaveAttribute(
      'href',
      '/customers/cust-1?bookings=all&returnTo=%2Fcustomers%3Fpage%3D2'
    )
  })
})
