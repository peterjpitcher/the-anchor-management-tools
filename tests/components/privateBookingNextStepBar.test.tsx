import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'

/**
 * The Next step bar at the top of a private booking: what it says, who it is waiting on, and that
 * its button runs the control the page already has (owner request, 5 December 2026).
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
vi.mock('@/components/features/invoices/RefundDialog', () => ({
  RefundDialog: ({ open }: { open: boolean }) => (open ? <div>Refund dialog is open</div> : null),
}))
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

import { waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import PrivateBookingDetailClient from '@/app/(authenticated)/private-bookings/[id]/PrivateBookingDetailClient'
import { NextStepBar } from '@/app/(authenticated)/private-bookings/[id]/NextStepBar'
import { sendBookingContract } from '@/app/actions/privateBookingActions'
import type { NextStep } from '@/services/private-bookings/next-step'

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
  deposit_amount: 250,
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
  deposit_confirmed_at: null,
  deposit_paid_date: null,
} as unknown as PrivateBookingWithDetails

function step(overrides: Partial<NextStep> = {}): NextStep {
  return {
    key: 'confirm_deposit',
    headline: 'Confirm the deposit and send the contract',
    detail: 'The customer has not been told about the £250.00 deposit yet.',
    waitingOn: 'staff',
    action: { kind: 'confirm_deposit', label: 'Confirm Deposit' },
    blockers: [],
    ...overrides,
  }
}

async function renderPage(
  initialBooking: PrivateBookingWithDetails,
  nextStep: NextStep | null,
  extra: Record<string, unknown> = {},
  perms: Partial<typeof permissions> = {},
) {
  const view = render(
    <PrivateBookingDetailClient
      bookingId="booking-1"
      initialBooking={initialBooking}
      permissions={{ ...permissions, ...perms }}
      paymentHistory={[]}
      depositRefunds={[]}
      nextStep={nextStep}
      {...extra}
    />,
  )
  await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Suppliers' })).toBeInTheDocument())
  return view
}

const bar = () => screen.getByRole('region', { name: 'Next step' })

describe('the Next step bar', () => {
  it('says what to do, who it is waiting on, and has one button: a staff step', () => {
    render(<NextStepBar nextStep={step()} canApproveRisk={false} controls={{ confirm_deposit: { run: () => {} } }} />)
    const region = screen.getByRole('region', { name: 'Next step' })
    expect(within(region).getByText('Confirm the deposit and send the contract')).toBeInTheDocument()
    expect(within(region).getByText('The customer has not been told about the £250.00 deposit yet.')).toBeInTheDocument()
    expect(within(region).getByText('Waiting on: you')).toBeInTheDocument()
    expect(within(region).getAllByRole('button')).toHaveLength(1)
    expect(within(region).getByRole('button', { name: 'Confirm Deposit' })).toBeInTheDocument()
  })

  it('a customer step: waiting on the customer, with the optional button', () => {
    const next = step({
      key: 'awaiting_deposit',
      headline: 'Waiting for the customer to pay the deposit',
      detail: '£250.00 deposit requested. The hold runs until Saturday 12 December.',
      waitingOn: 'customer',
      action: { kind: 'record_deposit_payment', label: 'Record Payment' },
    })
    render(<NextStepBar nextStep={next} canApproveRisk={false} controls={{ record_deposit_payment: { run: () => {} } }} />)
    expect(screen.getByText('Waiting on: the customer')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Record Payment' })).toBeInTheDocument()
  })

  it('nothing to do: no waiting label and no button', () => {
    render(<NextStepBar nextStep={step({ key: 'all_set', headline: 'All set for Friday 12 March', detail: null, waitingOn: 'nobody', action: null })} canApproveRisk={false} controls={{}} />)
    expect(screen.getByText('All set for Friday 12 March')).toBeInTheDocument()
    expect(screen.queryByText(/Waiting on/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('Approve the Risk: a manager sees "Waiting on: a manager" and no button unless they may approve', () => {
    const risk = step({
      key: 'approve_risk',
      headline: 'Approve the risk',
      detail: 'A manager has to approve the risk review before this booking can be confirmed.',
      waitingOn: 'manager',
      action: { kind: 'approve_risk', label: 'Approve the Risk' },
    })
    const { rerender } = render(<NextStepBar nextStep={risk} canApproveRisk={false} controls={{}} />)
    expect(screen.getByText('Waiting on: a manager')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve the Risk' })).not.toBeInTheDocument()

    rerender(<NextStepBar nextStep={risk} canApproveRisk controls={{ approve_risk: { run: () => {} } }} />)
    expect(screen.getByText('Waiting on: you')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve the Risk' })).toBeInTheDocument()
  })

  it('shows why the button cannot be used, as text', () => {
    const next = step({ key: 'send_contract', headline: 'Send the contract', action: { kind: 'send_contract', label: 'Email Contract' } })
    render(<NextStepBar nextStep={next} canApproveRisk={false} controls={{ send_contract: { run: () => {}, disabledReason: 'Add an email address to this booking to send the contract.' } }} />)
    expect(screen.getByRole('button', { name: 'Email Contract' })).toBeDisabled()
    expect(screen.getByText('Add an email address to this booking to send the contract.')).toBeInTheDocument()
  })

  it('renders nothing when there is no answer', () => {
    const { container } = render(<NextStepBar nextStep={null} canApproveRisk={false} controls={{}} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('the Next step bar on the booking page runs the control the page already has', () => {
  it('is the first thing on the page, above the customer line and every panel', async () => {
    await renderPage(draftBooking, step(), { depositConfirmation: { awaiting: true, holdExpiryPreview: null } })
    const main = bar().parentElement as HTMLElement
    expect(main.firstElementChild).toBe(bar())
    // The panel's own Confirm Deposit button is still there, after the bar.
    const buttons = screen.getAllByRole('button', { name: 'Confirm Deposit' })
    expect(buttons).toHaveLength(2)
    expect(bar().contains(buttons[0])).toBe(true)
    expect(bar().compareDocumentPosition(buttons[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('Confirm Deposit opens the Confirm Deposit dialog of the panel below', async () => {
    const user = userEvent.setup()
    await renderPage(draftBooking, step(), { depositConfirmation: { awaiting: true, holdExpiryPreview: null } })
    expect(screen.queryByRole('button', { name: 'Confirm and Send' })).not.toBeInTheDocument()
    await user.click(within(bar()).getByRole('button', { name: 'Confirm Deposit' }))
    expect(await screen.findByRole('button', { name: 'Confirm and Send' })).toBeInTheDocument()
  })

  it('no Confirm Deposit button for someone who cannot manage deposits', async () => {
    await renderPage(draftBooking, step(), { depositConfirmation: { awaiting: true, holdExpiryPreview: null } }, { canManageDeposits: false })
    expect(within(bar()).queryByRole('button')).not.toBeInTheDocument()
  })

  it('Email Contract calls the same send action as the Quick Actions button', async () => {
    vi.mocked(sendBookingContract).mockResolvedValue({ success: true, version: 2 } as never)
    const user = userEvent.setup()
    const next = step({ key: 'send_contract', headline: 'Send the contract', action: { kind: 'send_contract', label: 'Email Contract' } })
    await renderPage({ ...draftBooking, deposit_paid_date: '2026-12-02T10:00:00Z' } as PrivateBookingWithDetails, next)
    await user.click(within(bar()).getByRole('button', { name: 'Email Contract' }))
    await waitFor(() => expect(sendBookingContract).toHaveBeenCalledWith('booking-1'))
    expect(sendBookingContract).toHaveBeenCalledTimes(1)
  })

  it('Email Contract is disabled, with the reason, when the booking has no email address', async () => {
    const next = step({ key: 'send_contract', headline: 'Send the contract', action: { kind: 'send_contract', label: 'Email Contract' } })
    await renderPage({ ...draftBooking, contact_email: null } as unknown as PrivateBookingWithDetails, next)
    expect(within(bar()).getByRole('button', { name: 'Email Contract' })).toBeDisabled()
    expect(within(bar()).getByText('Add an email address to this booking to send the contract.')).toBeInTheDocument()
  })

  it('Record Acceptance Another Way opens the acceptance dialog', async () => {
    const user = userEvent.setup()
    const next = step({
      key: 'awaiting_signature',
      headline: 'Waiting for the customer to sign',
      waitingOn: 'customer',
      action: { kind: 'record_acceptance', label: 'Record Acceptance Another Way' },
    })
    await renderPage(draftBooking, next)
    await user.click(within(bar()).getByRole('button', { name: 'Record Acceptance Another Way' }))
    expect(await screen.findByRole('dialog', { name: 'Record Acceptance Another Way' })).toBeInTheDocument()
  })

  it('Record Payment opens the deposit payment dialog', async () => {
    const user = userEvent.setup()
    const next = step({
      key: 'awaiting_deposit',
      headline: 'Waiting for the customer to pay the deposit',
      waitingOn: 'customer',
      action: { kind: 'record_deposit_payment', label: 'Record Payment' },
    })
    await renderPage({ ...draftBooking, deposit_confirmed_at: '2026-12-01T10:00:00Z' } as PrivateBookingWithDetails, next)
    await user.click(within(bar()).getByRole('button', { name: 'Record Payment' }))
    expect(await screen.findByRole('dialog', { name: 'Record Payment' })).toBeInTheDocument()
  })

  it('Process Refund opens the refund dialog', async () => {
    const user = userEvent.setup()
    const next = step({ key: 'refund_owed', headline: 'Process the refund', action: { kind: 'process_refund', label: 'Process Refund' } })
    await renderPage({ ...draftBooking, status: 'cancelled' } as PrivateBookingWithDetails, next)
    await user.click(within(bar()).getByRole('button', { name: 'Process Refund' }))
    expect(await screen.findByText('Refund dialog is open')).toBeInTheDocument()
  })

  it('Confirm Booking opens Change Status', async () => {
    const user = userEvent.setup()
    const next = step({ key: 'confirm_booking', headline: 'Confirm the booking', action: { kind: 'confirm_booking', label: 'Confirm Booking' } })
    await renderPage({ ...draftBooking, deposit_paid_date: '2026-12-02T10:00:00Z' } as PrivateBookingWithDetails, next)
    await user.click(within(bar()).getByRole('button', { name: 'Confirm Booking' }))
    expect(await screen.findByRole('dialog', { name: 'Change Status' })).toBeInTheDocument()
  })

  const riskStep = step({
    key: 'approve_risk',
    headline: 'Approve the risk',
    waitingOn: 'manager',
    action: { kind: 'approve_risk', label: 'Approve the Risk' },
  })
  const paidDraft = { ...draftBooking, deposit_paid_date: '2026-12-02T10:00:00Z', risk_status: 'high' } as unknown as PrivateBookingWithDetails

  it('Approve the Risk goes to the risk decision in the Waiver & Risk panel, for a manager who may approve', async () => {
    const user = userEvent.setup()
    await renderPage(paidDraft, riskStep, { canOverrideCapacity: true })
    await user.click(within(bar()).getByRole('button', { name: 'Approve the Risk' }))
    expect(screen.getByLabelText('Risk decision')).toHaveFocus()
  })

  it('Approve the Risk is not offered without the gm_override permission: "Waiting on: a manager"', async () => {
    await renderPage(paidDraft, riskStep, { canOverrideCapacity: false })
    expect(within(bar()).queryByRole('button')).not.toBeInTheDocument()
    expect(within(bar()).getByText('Waiting on: a manager')).toBeInTheDocument()
  })

  it('Close Out goes to the Close Out panel', async () => {
    const user = userEvent.setup()
    const next = step({ key: 'close_out', headline: 'Close out the booking', action: { kind: 'close_out', label: 'Close Out' } })
    await renderPage({ ...draftBooking, status: 'confirmed', event_date: '2020-01-01', deposit_paid_date: '2019-12-01T10:00:00Z' } as unknown as PrivateBookingWithDetails, next)
    await user.click(within(bar()).getByRole('button', { name: 'Close Out' }))
    expect(document.getElementById('close-out-panel')).toHaveFocus()
  })

  it('shows no bar when the server could not work out a next step', async () => {
    await renderPage(draftBooking, null)
    expect(screen.queryByRole('region', { name: 'Next step' })).not.toBeInTheDocument()
  })
})
