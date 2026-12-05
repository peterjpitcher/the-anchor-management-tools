import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * Add item on the booking page: picking a vendor fills Unit Price from the vendor's typical rate
 * (the vendor record first, then getVendorRate), never overwrites a price staff have typed, and
 * leaves the field for staff when the vendor has no rate.
 */

const pathname = '/private-bookings/booking-1'
// One router for every render, as Next gives: the pages key their effects on it.
const router = vi.hoisted(() => ({ refresh: () => {}, push: () => {}, replace: () => {} }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ id: 'booking-1' }),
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
  getVendorRate: vi.fn(async () => ({ data: null })),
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

// The billing and receipt panels load their own data and are not what this file is about.
vi.mock('@/components/private-bookings/PrivateBookingBilling', () => ({ PrivateBookingBilling: () => null }))
vi.mock('@/components/private-bookings/PrivateBookingReceiptPanel', () => ({ PrivateBookingReceiptPanel: () => null }))

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }))
vi.mock('@/ds', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/ds')>()), toast }))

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
  usePermissions: () => ({ hasPermission: () => false }),
}))

// The signing panel loads its own data and is not what this file is about.
vi.mock('@/components/features/signing/BookingSigningPanel', () => ({ BookingSigningPanel: () => null }))

import PrivateBookingDetailClient from '@/app/(authenticated)/private-bookings/[id]/PrivateBookingDetailClient'
import { getVendors, getVendorRate } from '@/app/actions/privateBookingActions'

const mockedGetVendors = getVendors as unknown as Mock
const mockedGetVendorRate = getVendorRate as unknown as Mock

const booking = {
  id: 'booking-1',
  customer_id: null,
  customer_name: 'Jane Doe',
  customer_full_name: 'Jane Doe',
  customer_first_name: 'Jane',
  contact_phone: '+441234567890',
  contact_email: 'jane@example.com',
  event_date: '2027-03-20',
  start_time: '18:00:00',
  end_time: '23:00:00',
  event_type: 'Birthday party',
  guest_count: 30,
  status: 'confirmed',
  date_tbd: false,
  deposit_amount: 0,
  total_amount: 0,
  items: [],
  payments: [],
  audit_trail: [],
  invoice_id: null,
  contract_version: 0,
  contract_sent_at: null,
  outside_food: false,
  waiver_status: 'not_required',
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
  canViewPricing: false,
}

async function openVendorForm(): Promise<void> {
  render(
    <PrivateBookingDetailClient
      bookingId="booking-1"
      initialBooking={booking}
      permissions={permissions}
      paymentHistory={[]}
      depositRefunds={[]}
    />,
  )
  fireEvent.click(screen.getAllByRole('button', { name: /Add Item/ })[0])
  fireEvent.click(await screen.findByRole('radio', { name: 'Vendor' }))
  await screen.findByRole('option', { name: /Band Co/ })
}

const unitPrice = (): HTMLInputElement => screen.getByLabelText('Unit Price (£)') as HTMLInputElement
const vendorSelect = (): HTMLSelectElement => screen.getByLabelText('Select Vendor') as HTMLSelectElement

beforeEach(() => {
  vi.clearAllMocks()
  mockedGetVendorRate.mockResolvedValue({ data: null })
})

describe('booking page: add a vendor item', () => {
  it('fills Unit Price from the vendor record', async () => {
    mockedGetVendors.mockResolvedValue({ data: [{ id: 'v1', name: 'Band Co', service_type: 'Music', typical_rate: '£1,250.00' }] })
    await openVendorForm()

    fireEvent.change(vendorSelect(), { target: { value: 'v1' } })
    await waitFor(() => expect(unitPrice().value).toBe('1250.00'))
    expect(mockedGetVendorRate).not.toHaveBeenCalled()
  })

  it('looks the rate up when the vendor record has none', async () => {
    mockedGetVendors.mockResolvedValue({ data: [{ id: 'v1', name: 'Band Co', service_type: 'Music', typical_rate: '' }] })
    mockedGetVendorRate.mockResolvedValue({ data: { vendor_id: 'v1', typical_rate: '300', typical_rate_normalized: '300' } })
    await openVendorForm()

    fireEvent.change(vendorSelect(), { target: { value: 'v1' } })
    await waitFor(() => expect(unitPrice().value).toBe('300'))
    expect(mockedGetVendorRate).toHaveBeenCalledWith('v1')
  })

  it('leaves Unit Price empty for staff to type when the vendor has no rate', async () => {
    mockedGetVendors.mockResolvedValue({ data: [{ id: 'v1', name: 'Band Co', service_type: 'Music', typical_rate: '' }] })
    await openVendorForm()

    fireEvent.change(vendorSelect(), { target: { value: 'v1' } })
    await waitFor(() => expect(mockedGetVendorRate).toHaveBeenCalledWith('v1'))
    expect(unitPrice().value).toBe('')
    expect(unitPrice().readOnly).toBe(false)
  })
})
