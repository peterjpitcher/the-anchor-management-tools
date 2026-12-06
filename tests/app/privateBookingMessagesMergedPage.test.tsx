import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * Messages and Communications are one page: the thread and compose box, then "Sent and scheduled
 * by the system" (#system). Both parts need private_bookings view (or manage); sending needs send
 * (or manage). /communications redirects into the section.
 */

// Next's redirect throws to stop rendering; mimic that so the page stops where it would.
class RedirectSignal extends Error {
  constructor(public readonly target: string) {
    super(`redirect:${target}`)
  }
}

vi.mock('next/navigation', () => ({
  redirect: (target: string) => {
    throw new RedirectSignal(target)
  },
  notFound: () => {
    throw new Error('not-found')
  },
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/private-bookings/booking-1/messages',
}))

const getCurrentUserModuleActions = vi.fn()
vi.mock('@/app/actions/rbac', () => ({
  getCurrentUserModuleActions: (...args: unknown[]) => getCurrentUserModuleActions(...args),
}))

const getPrivateBooking = vi.fn()
vi.mock('@/app/actions/privateBookingActions', () => ({
  getPrivateBooking: (...args: unknown[]) => getPrivateBooking(...args),
  sendPrivateBookingSms: vi.fn(),
  sendPrivateBookingEmail: vi.fn(),
}))

vi.mock('@/lib/messaging/staff-email-option', () => ({ isStaffEmailOptionOn: vi.fn(async () => false) }))
vi.mock('@/lib/private-bookings/email-recipient', () => ({
  resolvePrivateBookingEmailRecipient: vi.fn(async () => ({ usable: false })),
}))
vi.mock('@/components/private-bookings/CommunicationsTabServer', () => ({
  CommunicationsTabServer: ({ bookingId }: { bookingId: string }) => (
    <div data-testid="system-history">History for {bookingId}</div>
  ),
}))

import MessagesPage from '@/app/(authenticated)/private-bookings/[id]/messages/page'
import ItemsRedirectPage from '@/app/(authenticated)/private-bookings/[id]/items/page'
import CommunicationsRedirectPage from '@/app/(authenticated)/private-bookings/[id]/communications/page'
import { PB_DETAIL_NAV } from '@/app/(authenticated)/private-bookings/_shared/nav'

const booking = {
  id: 'booking-1',
  customer_name: 'Jane Doe',
  customer_full_name: 'Jane Doe',
  customer_first_name: 'Jane',
  contact_phone: '+441234567890',
  contact_email: null,
  customer_id: null,
  status: 'confirmed',
  event_date: '2026-11-14',
  sms_queue: [],
} as unknown as PrivateBookingWithDetails

const params = Promise.resolve({ id: 'booking-1' })

async function renderPage(): Promise<void> {
  render(await MessagesPage({ params }))
}

describe('merged private booking Messages page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getPrivateBooking.mockResolvedValue({ data: booking })
  })

  it('shows the thread and the system section for someone who can view and send', async () => {
    getCurrentUserModuleActions.mockResolvedValue({ actions: ['view', 'send'] })
    await renderPage()

    expect(screen.getByRole('heading', { name: 'Send a Message' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send Message' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Type your message here...')).toBeEnabled()

    const system = document.getElementById('system')
    expect(system).not.toBeNull()
    expect(within(system as HTMLElement).getByRole('heading', { level: 2, name: 'Sent and scheduled by the system' })).toBeInTheDocument()
    expect(within(system as HTMLElement).getByTestId('system-history')).toHaveTextContent('History for booking-1')
  })

  it('puts the system section after the thread', async () => {
    getCurrentUserModuleActions.mockResolvedValue({ actions: ['manage'] })
    await renderPage()

    const history = screen.getByRole('heading', { name: 'Message History' })
    const system = document.getElementById('system') as HTMLElement
    expect(history.compareDocumentPosition(system) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps sending off for someone who can only view, and still shows the system section', async () => {
    getCurrentUserModuleActions.mockResolvedValue({ actions: ['view'] })
    await renderPage()

    expect(screen.getByText('SMS sending disabled')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Type your message here...')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send Message' })).toBeDisabled()
    expect(screen.getByTestId('system-history')).toBeInTheDocument()
  })

  it('shows neither part to someone without view or manage', async () => {
    getCurrentUserModuleActions.mockResolvedValue({ actions: ['send'] })
    await expect(MessagesPage({ params })).rejects.toMatchObject({ target: '/unauthorized' })
    expect(getPrivateBooking).not.toHaveBeenCalled()
  })

  it('does not show the system section when the booking cannot be loaded', async () => {
    getCurrentUserModuleActions.mockResolvedValue({ actions: ['view', 'send'] })
    getPrivateBooking.mockResolvedValue({ error: 'Something broke' })
    await renderPage()

    expect(screen.getByText('Something broke')).toBeInTheDocument()
    expect(document.getElementById('system')).toBeNull()
  })
})

describe('old Communications link', () => {
  it('redirects to the system section of Messages', async () => {
    await expect(CommunicationsRedirectPage({ params })).rejects.toMatchObject({
      target: '/private-bookings/booking-1/messages#system',
    })
  })
})

describe('old Items link', () => {
  it('redirects to the booking page', async () => {
    await expect(ItemsRedirectPage({ params })).rejects.toMatchObject({
      target: '/private-bookings/booking-1',
    })
  })
})

describe('booking tab row', () => {
  it('offers Overview and Messages, and no Items or Communications tab', () => {
    const nav = PB_DETAIL_NAV('booking-1')
    expect(nav.map((item) => item.label)).toEqual(['Overview', 'Messages'])
    expect(nav.map((item) => item.href)).toEqual([
      '/private-bookings/booking-1',
      '/private-bookings/booking-1/messages',
    ])
  })
})
