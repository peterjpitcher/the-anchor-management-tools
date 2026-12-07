import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The customer page (owner, 7 December 2026): the email address and the email marketing state
 * used to appear only inside the "Email Customer" pop-up. These tests hold the page to showing
 * a customer's own details, to keeping every contact control the four old cards carried, and to
 * putting the details ahead of the message thread in the markup (which is what a phone shows
 * first).
 */

const state = vi.hoisted(() => ({
  customer: null as Record<string, unknown> | null,
  permissions: new Set<string>(),
  emailBlock: null as Record<string, unknown> | null,
}))
const actions = vi.hoisted(() => ({
  toggleCustomerSmsOptIn: vi.fn(async () => ({ success: true })),
  toggleCustomerWhatsAppOptIn: vi.fn(async () => ({ success: true })),
  getCustomerEmailBlock: vi.fn(async () => (state.emailBlock ? { block: state.emailBlock } : { error: 'no' })),
}))

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'cust-1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => '/customers/cust-1',
  useSearchParams: () => new URLSearchParams(),
}))

/** Every query the page makes resolves to no rows, except the customer itself. */
function query(table: string) {
  const result = () =>
    table === 'customers' ? { data: state.customer, error: null } : { data: [], error: null }
  const chain: Record<string, unknown> = {}
  const self = new Proxy(chain, {
    get(_target, prop) {
      if (prop === 'then') return (resolve: (value: unknown) => void) => resolve(result())
      if (prop === 'single' || prop === 'maybeSingle') return async () => result()
      return () => self
    },
  })
  return self
}
// One client for the life of the test, as the real provider gives: the page reloads whenever
// the client changes identity.
const client = { from: (table: string) => query(table) }
vi.mock('@/components/providers/SupabaseProvider', () => ({ useSupabase: () => client }))
vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({
    hasPermission: (module: string, action: string) => state.permissions.has(`${module}.${action}`),
  }),
}))
vi.mock('@/app/actions/customerSmsActions', () => ({
  toggleCustomerSmsOptIn: actions.toggleCustomerSmsOptIn,
  toggleCustomerWhatsAppOptIn: actions.toggleCustomerWhatsAppOptIn,
  getCustomerConsentAudit: vi.fn(async () => ({ data: [] })),
  exportCustomerConsentAudit: vi.fn(async () => ({ error: 'not under test' })),
  getCustomerMessages: vi.fn(async () => ({ messages: [] })),
  getCustomerSmsStats: vi.fn(async () => ({
    stats: { totalMessages: 12, deliveredMessages: 11, failedMessages: 1, deliveryRate: 92 },
  })),
}))
vi.mock('@/app/actions/messageActions', () => ({ markMessagesAsRead: vi.fn() }))
vi.mock('@/app/actions/customerEmailActions', () => ({ sendCustomerEmail: vi.fn() }))
vi.mock('@/app/actions/emailSuppressionActions', () => ({
  getCustomerEmailBlock: actions.getCustomerEmailBlock,
  clearCustomerEmailBlock: vi.fn(),
}))
vi.mock('@/app/actions/customers', () => ({ updateCustomer: vi.fn(), updateCustomerNotes: vi.fn() }))
vi.mock('@/app/actions/customer-labels', () => ({
  getCustomerLabels: vi.fn(async () => ({ data: [] })),
  getCustomerLabelAssignments: vi.fn(async () => ({ data: [] })),
}))
// Not under test, and each pulls in server actions of its own.
vi.mock('@/components/features/messages/MessageThread', () => ({
  MessageThread: () => <div data-testid="message-thread" />,
}))
vi.mock('@/components/features/customers/CustomerLabelSelector', () => ({
  CustomerLabelSelector: () => <div data-testid="label-selector" />,
}))
vi.mock('@/components/features/customers/MergeCustomerDialog', () => ({ MergeCustomerDialog: () => null }))
vi.mock('@/components/features/customers/UpdateBookingContactsModal', () => ({
  UpdateBookingContactsModal: () => null,
}))

import CustomerViewPage from '@/app/(authenticated)/customers/[id]/page'

const BASE_CUSTOMER = {
  id: 'cust-1',
  first_name: 'Lovedeep',
  last_name: 'Vaid',
  email: 'lovedeep@example.com',
  mobile_number: '+447700900123',
  created_at: '2026-03-14T12:00:00.000Z',
  sms_opt_in: true,
  sms_delivery_failures: 2,
  last_sms_failure_reason: null,
  sms_deactivation_reason: null,
  whatsapp_opt_in: false,
  whatsapp_status: 'opted_out',
  whatsapp_delivery_failures: 0,
  last_whatsapp_failure_reason: null,
  last_successful_whatsapp_at: null,
  last_whatsapp_inbound_at: null,
  internal_notes: 'Likes the window table',
}

const ALL_PERMISSIONS = [
  'customers.manage',
  'customers.delete',
  'customers.manage_contact_preferences',
  'customers.manage_whatsapp_opt_in',
  'customers.view_contact_preferences',
  'messages.view',
  'messages.send_transactional',
]

async function renderPage() {
  render(<CustomerViewPage />)
  return screen.findByRole('heading', { name: 'Customer Details' })
}


describe('customer page: details and contact preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.customer = { ...BASE_CUSTOMER }
    state.permissions = new Set(ALL_PERMISSIONS)
    state.emailBlock = {
      email: 'lovedeep@example.com',
      suppressed: false,
      suppressionReason: null,
      emailStatus: 'valid',
      deactivatedAt: null,
      deliveryFailures: 0,
      lastFailureReason: null,
      marketingOptIn: true,
      marketingOptedOutAt: null,
    }
  })

  it('shows the name, mobile, email and the date they became a customer on the page itself', async () => {
    const heading = await renderPage()
    const details = within(heading.closest('div')!.parentElement!.parentElement as HTMLElement)

    expect(details.getByText('Lovedeep Vaid')).toBeInTheDocument()
    expect(details.getByText('+447700900123')).toBeInTheDocument()
    expect(details.getByText('lovedeep@example.com')).toBeInTheDocument()
    expect(details.getByText('14 Mar 2026')).toBeInTheDocument()
  })

  it('says so when the customer has no email, and does not ask for an email state', async () => {
    state.customer = { ...BASE_CUSTOMER, email: null }
    await renderPage()

    expect(screen.getByText('No email')).toBeInTheDocument()
    expect(screen.getByText('No Email Address')).toBeInTheDocument()
    expect(actions.getCustomerEmailBlock).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Email Customer' })).not.toBeInTheDocument()
  })

  it('shows the marketing email state without opening the email pop-up', async () => {
    await renderPage()

    expect(await screen.findByText('Marketing Email Opted In')).toBeInTheDocument()
    expect(screen.getByText('valid')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows an unsubscribed customer and a blocked address', async () => {
    state.emailBlock = {
      ...state.emailBlock,
      marketingOptIn: false,
      marketingOptedOutAt: '2026-11-28T10:00:00.000Z',
      suppressed: true,
      suppressionReason: 'bounce',
      emailStatus: 'bounced',
      deliveryFailures: 1,
    }
    await renderPage()

    expect(await screen.findByText('Marketing Email Unsubscribed')).toBeInTheDocument()
    expect(screen.getByText(/Email to this address is blocked \(bounce\)/)).toBeInTheDocument()
    expect(screen.getByText(/1 failed send\b/)).toBeInTheDocument()
  })

  it('keeps every SMS and WhatsApp control the separate cards carried', async () => {
    await renderPage()

    const sms = within(screen.getByRole('region', { name: 'SMS' }))
    expect(sms.getByText('SMS Active')).toBeInTheDocument()
    expect(sms.getByText('2 failed deliveries')).toBeInTheDocument()
    expect(await sms.findByText('Delivery Rate')).toBeInTheDocument()
    expect(sms.getByText('92%')).toBeInTheDocument()
    fireEvent.click(sms.getByRole('button', { name: 'Deactivate SMS' }))
    await waitFor(() => expect(actions.toggleCustomerSmsOptIn).toHaveBeenCalledWith('cust-1', false))

    const whatsApp = within(screen.getByRole('region', { name: 'WhatsApp' }))
    expect(whatsApp.getByText('WhatsApp Inactive')).toBeInTheDocument()
    expect(whatsApp.getByText('opted_out')).toBeInTheDocument()
    expect(whatsApp.getByText('Last inbound')).toBeInTheDocument()
    fireEvent.click(whatsApp.getByRole('button', { name: 'Activate WhatsApp' }))
    await waitFor(() => expect(actions.toggleCustomerWhatsAppOptIn).toHaveBeenCalledWith('cust-1', true))
  })

  it('hides the switches and Edit Details from someone who may only look', async () => {
    state.permissions = new Set(['customers.view_contact_preferences'])
    await renderPage()

    expect(screen.queryByRole('button', { name: 'Edit Details' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Deactivate SMS' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Activate WhatsApp' })).not.toBeInTheDocument()
    expect(screen.getByText('lovedeep@example.com')).toBeInTheDocument()
  })

  it('shows no email line to a role that may not read contact preferences', async () => {
    // The live Deputy role holds customers view without view_contact_preferences.
    state.permissions = new Set(['customers.manage'])
    await renderPage()

    expect(screen.queryByRole('region', { name: 'Email' })).not.toBeInTheDocument()
    expect(screen.queryByText('Email status not available')).not.toBeInTheDocument()
    expect(actions.getCustomerEmailBlock).not.toHaveBeenCalled()
    expect(screen.getByRole('region', { name: 'SMS' })).toBeInTheDocument()
  })

  it('opens the edit form from the details card with the saved values in it', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }))

    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByLabelText('First Name')).toHaveValue('Lovedeep')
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
