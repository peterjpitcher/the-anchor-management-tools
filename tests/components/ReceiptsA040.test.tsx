import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ReceiptMobileCard } from '@/app/(authenticated)/receipts/_components/ui/ReceiptMobileCard'
import ReceiptsClient from '@/app/(authenticated)/receipts/_components/ReceiptsClient'

const deleteReceiptFile = vi.fn()
const routerReplace = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: routerReplace }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/ds/primitives/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({
    hasPermission: () => true,
  }),
}))

vi.mock('@/components/providers/SupabaseProvider', () => ({
  useSupabase: () => ({}),
}))

vi.mock('@/app/actions/receipts', () => ({
  deleteReceiptFile: (...args: unknown[]) => deleteReceiptFile(...args),
  getReceiptSignedUrl: vi.fn().mockResolvedValue({ url: 'https://example.com/receipt.pdf' }),
  markReceiptTransaction: vi.fn().mockResolvedValue({ transaction: { status: 'completed' } }),
  updateReceiptClassification: vi.fn().mockResolvedValue({ success: true }),
}))

vi.mock('@/app/(authenticated)/receipts/_components/ui/ReceiptFilters', () => ({
  ReceiptFilters: () => <div>Receipt filters</div>,
}))

vi.mock('@/app/(authenticated)/receipts/_components/ui/ReceiptList', () => ({
  ReceiptList: () => <div>Receipt list</div>,
}))


const transaction: any = {
  id: 'tx-1',
  transaction_date: '2026-06-24',
  details: 'Coffee',
  vendor_name: 'Cafe',
  expense_category: 'food_drink',
  expense_category_source: 'manual',
  amount_in: 0,
  amount_out: 12,
  amount_total: 12,
  status: 'completed',
  notes: null,
  receipt_required: true,
  files: [{ id: 'file-1', file_name: 'receipt.pdf' }],
  autoRule: null,
}

describe('Receipts A-040', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    deleteReceiptFile.mockResolvedValue({ success: true })
  })

  it('confirms mobile receipt file deletion before calling the action', async () => {
    render(
      <ReceiptMobileCard
        transaction={transaction}
        vendorOptions={[]}
        onUpdate={vi.fn()}
        onRuleSuggestion={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete receipt.pdf' }))

    expect(screen.getByRole('dialog', { name: 'Delete Receipt File' })).toBeInTheDocument()
    expect(deleteReceiptFile).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(deleteReceiptFile).toHaveBeenCalledWith('file-1'))
  })

  it('shows the strip, the toolbar and the list, and no longer the upload, export or rules', () => {
    render(
      <ReceiptsClient
        initialData={{
          transactions: [],
          knownVendors: [],
          availableMonths: [],
          pagination: { page: 1, pageSize: 25, total: 0 },
          aiStatus: null,
          summary: {
            totals: { pending: 4, completed: 0, autoCompleted: 0, noReceiptRequired: 0, cantFind: 1 },
            failedAiJobCount: 0,
            completedWithoutReceipt: 0,
            lastImport: null,
          },
        } as any}
        availableCardMembers={[]}
        toConfirm={{ items: [], loadError: null, canConfirm: true }}
        initialFilters={{
          status: 'all',
          direction: 'all',
          sourceType: 'all',
          cardMember: '',
          showOnlyOutstanding: true,
          groupByVendor: false,
          missingVendorOnly: false,
          missingExpenseOnly: false,
          completedWithoutReceipt: false,
          search: '',
        }}
      />,
    )

    expect(screen.getByRole('link', { name: /^Outstanding/ })).toBeInTheDocument()
    expect(screen.getByText('Receipt filters')).toBeInTheDocument()
    expect(screen.getByText('Receipt list')).toBeInTheDocument()
    // The header and the Rules tab carry these now.
    expect(screen.queryByText('Receipt upload control')).not.toBeInTheDocument()
    expect(screen.queryByText('Receipt export control')).not.toBeInTheDocument()
    expect(screen.queryByText('Receipt rules')).not.toBeInTheDocument()
  })
})
