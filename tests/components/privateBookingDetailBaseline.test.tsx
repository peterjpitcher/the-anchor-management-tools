import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * The booking page keeps every heading, button and link it had before the Next step bar was added
 * (CLAUDE.md, "A styling pass that swaps a raw control"). The lists below were captured from the
 * page as it was at HEAD, before any change to it; the bar is the only thing allowed to add to them.
 */

const pathname = '/private-bookings/booking-1'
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

const grantedPermissions = new Set<string>()
vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({
    hasPermission: (module: string, action: string) => grantedPermissions.has(`${module}:${action}`),
  }),
}))

// The signing panel loads its own data and is not what this file is about.
vi.mock('@/components/features/signing/BookingSigningPanel', () => ({ BookingSigningPanel: () => null }))
vi.mock('@/app/actions/signing-bookings', () => ({ recordContractAcceptedAnotherWay: vi.fn() }))

import { cleanup, waitFor, within } from '@testing-library/react'
import type { NextStep } from '@/services/private-bookings/next-step'
import PrivateBookingDetailClient from '@/app/(authenticated)/private-bookings/[id]/PrivateBookingDetailClient'

const permissions = {
  canEdit: true,
  canDelete: false,
  canManageDeposits: true,
  canSendSms: true,
  canManageSpaces: true,
  canManageCatering: true,
  canManageVendors: true,
  canEditPayments: true,
  canRefund: true,
  canInvoice: false,
  canViewPricing: true,
}

const base = {
  id: 'booking-1',
  customer_id: null,
  customer_name: 'Jane Doe',
  customer_full_name: 'Jane Doe',
  customer_first_name: 'Jane',
  contact_phone: '+441234567890',
  contact_email: 'jane@example.com',
  event_date: '2099-03-12',
  start_time: '18:00:00',
  end_time: '23:00:00',
  event_type: 'Birthday party',
  guest_count: 30,
  date_tbd: false,
  total_amount: 0,
  items: [],
  payments: [],
  audit_trail: [],
  invoice_id: null,
  contract_version: 1,
  contract_sent_at: '2026-12-01T10:00:00Z',
  contract_accepted_at: null,
  created_at: '2026-09-01T10:00:00Z',
  updated_at: '2026-09-01T10:00:00Z',
}

const draftBooking = {
  ...base,
  status: 'draft',
  deposit_amount: 250,
  deposit_confirmed_at: null,
  deposit_paid_date: null,
} as unknown as PrivateBookingWithDetails

const confirmedBooking = {
  ...base,
  status: 'confirmed',
  deposit_amount: 250,
  deposit_confirmed_at: '2026-12-01T10:00:00Z',
  deposit_paid_date: '2026-12-02T10:00:00Z',
  contract_accepted_at: '2026-12-03T10:00:00Z',
} as unknown as PrivateBookingWithDetails

/** Everything a person can read or press on the page, in document order. */
function surface(root: HTMLElement = document.body) {
  const scope = within(root)
  return {
    headings: scope.getAllByRole('heading').map((heading) => `h${heading.tagName.slice(1)} ${heading.textContent}`),
    buttons: scope.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent ?? ''),
    links: scope.getAllByRole('link').map((link) => `${link.textContent} -> ${link.getAttribute('href')}`),
  }
}

const someNextStep: NextStep = {
  key: 'send_contract',
  headline: 'Send the contract',
  detail: 'The customer needs the contract before this booking can be confirmed.',
  waitingOn: 'staff',
  action: { kind: 'send_contract', label: 'Email Contract' },
  blockers: [],
}

/** The page as a person sees it with the Next step bar hidden: the bar is the one thing allowed to be new. */
function surfaceWithoutBar() {
  const bar = document.querySelector<HTMLElement>('section[aria-label="Next step"]')
  expect(bar).not.toBeNull()
  bar!.hidden = true
  return surface()
}

async function renderPage(initialBooking: PrivateBookingWithDetails, extra: Record<string, unknown> = {}, nextStep?: NextStep) {
  const view = render(
    <PrivateBookingDetailClient
      bookingId="booking-1"
      initialBooking={initialBooking}
      permissions={permissions}
      paymentHistory={[]}
      depositRefunds={[]}
      nextStep={nextStep}
      {...extra}
    />,
  )
  // The workflow panels load their own data in turn, and under load (or another zone's timing) a
  // snapshot taken after the first one lands misses the rest. Wait for the last panel on the page.
  await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Suppliers' })).toBeInTheDocument())
  await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'No history yet' })).toBeInTheDocument())
  await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'No payments yet' })).toBeInTheDocument())
  return view
}

describe('the booking page as it was before the Next step bar', () => {
  it('a draft with its deposit still to be confirmed', async () => {
    const props = { depositConfirmation: { awaiting: true, holdExpiryPreview: null } }
    await renderPage(draftBooking, props)
    const before = surface()
    expect(before).toMatchInlineSnapshot(`
      {
        "buttons": [
          "Back to Private Bookings",
          "More",
          "Change Status",
          "Back to Private Bookings",
          "More",
          "Change Status",
          "Confirm Deposit",
          "Add Item",
          "Save Risk Review",
          "Add Supplier",
          "Propose Deduction",
          "Log Complaint",
          "Add Note",
          "Apply Discount",
          "Edit deposit amount",
          "Record Payment",
          "Pay via PayPal",
          "Copy Payment Link",
          "Download Contract",
          "Email Contract",
          "Lock Record",
        ],
        "headings": [
          "h1 Jane Doe",
          "h1 Jane Doe",
          "h3 Event Details",
          "h3 Booking Items",
          "h3 No items yet",
          "h3 Waiver & Risk",
          "h4 Risk Review",
          "h3 Suppliers",
          "h3 No suppliers yet",
          "h3 Deposit Deductions",
          "h3 No deductions yet",
          "h4 Propose a Deduction",
          "h3 Complaints",
          "h3 No complaints yet",
          "h4 Log a Complaint",
          "h3 Quick Booking Update",
          "h3 Financial Summary",
          "h4 Payment History",
          "h3 No payments yet",
          "h3 Quick Actions",
          "h3 Booking Information",
          "h3 Record Lock",
          "h3 Audit Trail",
          "h3 No history yet",
        ],
        "links": [
          "Edit -> /private-bookings/booking-1/edit",
          "Edit -> /private-bookings/booking-1/edit",
          "+441234567890 -> tel:+441234567890",
          "jane@example.com -> mailto:jane@example.com",
          "Staff Event Sheet -> /api/private-bookings/event-sheet?bookingId=booking-1",
        ],
      }
    `)

    // With the bar on, everything above is still there, in the same order.
    cleanup()
    await renderPage(draftBooking, props, someNextStep)
    expect(surfaceWithoutBar()).toEqual(before)
  })

  it('a confirmed booking with its deposit paid', async () => {
    await renderPage(confirmedBooking)
    const before = surface()
    expect(before).toMatchInlineSnapshot(`
      {
        "buttons": [
          "Back to Private Bookings",
          "More",
          "Change Status",
          "Back to Private Bookings",
          "More",
          "Change Status",
          "Resend Calendar Invite",
          "Add Item",
          "Save Risk Review",
          "Add Supplier",
          "Propose Deduction",
          "Log Complaint",
          "Add Note",
          "Apply Discount",
          "Process Refund",
          "Download Contract",
          "Email Contract",
          "Lock Record",
        ],
        "headings": [
          "h1 Jane Doe",
          "h1 Jane Doe",
          "h3 Event Details",
          "h3 Booking Items",
          "h3 No items yet",
          "h3 Waiver & Risk",
          "h4 Risk Review",
          "h3 Suppliers",
          "h3 No suppliers yet",
          "h3 Deposit Deductions",
          "h3 No deductions yet",
          "h4 Propose a Deduction",
          "h3 Complaints",
          "h3 No complaints yet",
          "h4 Log a Complaint",
          "h3 Quick Booking Update",
          "h3 Financial Summary",
          "h4 Payment History",
          "h3 No payments yet",
          "h3 Quick Actions",
          "h3 Booking Information",
          "h3 Record Lock",
          "h3 Audit Trail",
          "h3 No history yet",
        ],
        "links": [
          "Edit -> /private-bookings/booking-1/edit",
          "Edit -> /private-bookings/booking-1/edit",
          "+441234567890 -> tel:+441234567890",
          "jane@example.com -> mailto:jane@example.com",
          "Staff Event Sheet -> /api/private-bookings/event-sheet?bookingId=booking-1",
        ],
      }
    `)

    cleanup()
    await renderPage(confirmedBooking, {}, someNextStep)
    expect(surfaceWithoutBar()).toEqual(before)
  })
})
