// The OJ Projects client drawer: uploaded documents appear for a super admin and are absent for
// everyone else. ClientsClient is the file clients/page.tsx imports (checked 5 December 2026).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({ listDocuments: vi.fn() }))
// Every money figure the drawer reads; the drawer only draws its panels once the balance has loaded.
const BALANCE = vi.hoisted(() => ({
  unpaidInvoiceBalance: 0, draftInvoiceTotal: 0, creditNoteTotal: 0, unbilledTimeTotal: 0, unbilledMileageTotal: 0,
  unbilledOneOffTotal: 0, unbilledRecurringTotal: 0, unbilledTotal: 0, invoicedOnAccountTotal: 0, totalOutstanding: 0, invoices: [],
}))

vi.mock('@/contexts/PermissionContext', () => ({ usePermissions: () => ({ hasPermission: () => true, loading: false }) }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/oj-projects/clients',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/actions/oj-projects/client-balance', () => ({ getClientBalance: vi.fn(async () => ({ balance: BALANCE })) }))
vi.mock('@/app/actions/oj-projects/client-statement', () => ({ getClientStatement: vi.fn(), sendStatementEmail: vi.fn() }))
vi.mock('@/app/actions/oj-projects/work-record', () => ({ getWorkRecord: vi.fn() }))
vi.mock('@/app/actions/oj-projects/recurring-charges', () => ({
  createRecurringCharge: vi.fn(),
  disableRecurringCharge: vi.fn(),
  getRecurringCharges: vi.fn(async () => ({ charges: [] })),
  updateRecurringCharge: vi.fn(),
}))
vi.mock('@/app/actions/oj-projects/clients', () => ({
  createOJClient: vi.fn(),
  deleteOJClient: vi.fn(),
  getOJClients: vi.fn(),
  updateOJClient: vi.fn(),
}))
vi.mock('@/app/actions/oj-projects/vendor-settings', () => ({
  getVendorBillingSettings: vi.fn(async () => ({ settings: null })),
  upsertVendorBillingSettings: vi.fn(),
}))
vi.mock('@/components/features/signing/CommercialSigningPanels', () => ({
  ClientAgreementPanel: () => <div>Agreement panel</div>,
}))
vi.mock('@/app/actions/signing-upload-client', () => ({
  listUploadedDocumentsForClient: mocks.listDocuments,
  getClientContactsForSigning: vi.fn(),
  listClientsForSigning: vi.fn(),
}))

import { ClientsClient } from '@/app/(authenticated)/oj-projects/clients/_components/ClientsClient'

const CLIENT = {
  id: '77777777-7777-4777-8777-777777777777',
  name: 'Acme Ltd',
  contact_name: null,
  email: null,
  phone: null,
  address: null,
  vat_number: null,
  payment_terms: null,
  notes: null,
  projectCount: 0,
  retainerHours: null,
}

async function openDrawer(): Promise<void> {
  render(<ClientsClient initialClients={[CLIENT]} />)
  const user = userEvent.setup()
  await user.click(screen.getAllByRole('button', { name: 'Actions' })[0])
  await user.click(await screen.findByRole('menuitem', { name: 'View' }))
  await screen.findByText('Agreement panel')
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('OJ Projects client drawer: uploaded documents', () => {
  it('shows the client\'s uploaded documents beside the agreement panel for a super admin', async () => {
    mocks.listDocuments.mockResolvedValue({
      success: true,
      data: [{ draftId: 'd1', seriesId: 'd1', title: 'Services agreement', brand: 'staff', version: 1, documentId: 'doc-1', status: 'completed', signerNames: [], signedCount: 1, signerCount: 1, updatedAt: '2026-12-03T10:00:00.000Z', expiresAt: null, vendorName: null }],
    })
    await openDrawer()
    expect(await screen.findByText('Services agreement')).toBeInTheDocument()
    expect(mocks.listDocuments).toHaveBeenCalledWith(CLIENT.id)
  })

  it('has no uploaded documents panel at all for anyone who is not a super admin', async () => {
    mocks.listDocuments.mockResolvedValue({ success: false, error: 'Insufficient permissions', code: 'forbidden' })
    await openDrawer()
    await waitFor(() => expect(mocks.listDocuments).toHaveBeenCalledWith(CLIENT.id))
    expect(screen.queryByText('Uploaded Documents')).not.toBeInTheDocument()
    expect(screen.queryByText('No uploaded documents')).not.toBeInTheDocument()
    expect(screen.getByText('Agreement panel')).toBeInTheDocument()
  })
})
