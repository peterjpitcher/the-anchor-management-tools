import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * After a change the booking page reloads once, through router.refresh(), and takes the new
 * booking from its props without a loading screen. The history shows the newest entries and
 * offers the rest.
 */

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/private-bookings/booking-1',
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
  addPrivateBookingNote: vi.fn(async () => ({ success: true })),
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

vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}))
vi.mock('@/components/features/signing/BookingSigningPanel', () => ({ BookingSigningPanel: () => null }))
vi.mock('@/app/actions/signing-bookings', () => ({ recordContractAcceptedAnotherWay: vi.fn() }))

import PrivateBookingDetailClient from '@/app/(authenticated)/private-bookings/[id]/PrivateBookingDetailClient'
import { addPrivateBookingNote } from '@/app/actions/privateBookingActions'

function booking(overrides: Record<string, unknown> = {}): PrivateBookingWithDetails {
  return {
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
    ...overrides,
  } as unknown as PrivateBookingWithDetails
}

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
  canViewPricing: false,
}

function renderPage(initialBooking: PrivateBookingWithDetails) {
  return render(
    <PrivateBookingDetailClient
      bookingId="booking-1"
      initialBooking={initialBooking}
      permissions={permissions}
      paymentHistory={[]}
      depositRefunds={[]}
    />,
  )
}

describe('private booking page reload', () => {
  it('reloads once through the router after a note is added, and takes the new booking from props', async () => {
    const view = renderPage(booking())

    fireEvent.change(screen.getByLabelText('Quick booking update'), { target: { value: 'Called the guest' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add Note' }))

    await waitFor(() => expect(addPrivateBookingNote).toHaveBeenCalledWith('booking-1', 'Called the guest'))
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Loading booking…')).toBeNull()

    view.rerender(
      <PrivateBookingDetailClient
        bookingId="booking-1"
        initialBooking={booking({ guest_count: 45 })}
        permissions={permissions}
        paymentHistory={[]}
        depositRefunds={[]}
      />,
    )
    expect(await screen.findByText('45 guests')).toBeTruthy()
  })

  it('offers the full history when older entries were left out', () => {
    renderPage(
      booking({
        audit_trail: [{ id: 'a1', booking_id: 'booking-1', action: 'note_added', performed_at: '2026-09-02T10:00:00Z', metadata: { note_text: 'Hello' } }],
        audit_trail_has_more: true,
      }),
    )

    const link = screen.getByRole('link', { name: 'Show Full History' })
    expect(link.getAttribute('href')).toBe('/private-bookings/booking-1?history=all')
  })

  it('does not offer it when the whole history is on the page', () => {
    renderPage(booking({ audit_trail: [], audit_trail_has_more: false }))

    expect(screen.queryByRole('link', { name: 'Show Full History' })).toBeNull()
  })
})
