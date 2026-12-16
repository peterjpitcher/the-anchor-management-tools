// The "..." menu on a payment offers only what makes sense for its status.
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ReceiptTableRow } from '@/app/(authenticated)/receipts/_components/ui/ReceiptTableRow'
import { ReceiptMobileCard } from '@/app/(authenticated)/receipts/_components/ui/ReceiptMobileCard'
import type { WorkspaceTransaction } from '@/app/(authenticated)/receipts/_components/ui/expenseChoice'

vi.mock('react-hot-toast', () => {
  const toast = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), custom: vi.fn(), dismiss: vi.fn() })
  return { toast, default: toast }
})
vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}))
vi.mock('@/components/providers/SupabaseProvider', () => ({ useSupabase: () => ({}) }))
vi.mock('@/app/actions/receipts', () => ({
  deleteReceiptFile: vi.fn(),
  getReceiptSignedUrl: vi.fn(),
  getReceiptTransactionHistory: vi.fn(),
  markReceiptTransaction: vi.fn(),
  refreshReceiptInvoiceCopy: vi.fn(),
  updateReceiptClassification: vi.fn(),
  updateReceiptNote: vi.fn(),
  cancelReceiptUpload: vi.fn(),
  completeReceiptUpload: vi.fn(),
  createReceiptUploadUrl: vi.fn(),
}))
vi.mock('@/app/actions/receipt-ai', () => ({ decideReceiptAiCategory: vi.fn() }))

const SLOW = { timeout: 10_000 }

function transaction(status: string): WorkspaceTransaction {
  return {
    id: 'tx-1',
    transaction_date: '2026-09-01',
    details: 'CARD PURCHASE TESCO',
    amount_in: null,
    amount_out: 12.5,
    status,
    source_type: 'bank',
    vendor_name: 'Tesco',
    expense_category: null,
    files: [],
    autoRule: null,
  } as unknown as WorkspaceTransaction
}

// The menu lists the red action last.
const ALL = ['Mark done', 'No receipt needed', 'Reopen', 'History', "Can't find"]

const CASES: Array<[string, string[]]> = [
  ['pending', ['Mark done', 'No receipt needed', "Can't find", 'History']],
  ['completed', ['No receipt needed', "Can't find", 'Reopen', 'History']],
  ['no_receipt_required', ['Mark done', "Can't find", 'Reopen', 'History']],
  ['cant_find', ['Mark done', 'No receipt needed', 'Reopen', 'History']],
  ['auto_completed', ALL],
]

const layouts: Array<[string, (tx: WorkspaceTransaction) => void]> = [
  [
    'table row',
    (tx) => {
      render(
        <table>
          <tbody>
            <ReceiptTableRow transaction={tx} vendorOptions={[]} onUpdate={vi.fn()} onRuleSuggestion={vi.fn()} />
          </tbody>
        </table>
      )
    },
  ],
  [
    'phone card',
    (tx) => {
      render(<ReceiptMobileCard transaction={tx} vendorOptions={[]} onUpdate={vi.fn()} onRuleSuggestion={vi.fn()} />)
    },
  ],
]

describe.each(layouts)('the actions menu on the %s', (_name, draw) => {
  it.each(CASES)('offers the right actions for a %s payment', async (status, expected) => {
    draw(transaction(status))

    // The labelled button is always there; the rest is behind the menu.
    expect(screen.getByRole('button', { name: 'Attach receipt' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'More actions for CARD PURCHASE TESCO' }))

    await screen.findAllByRole('menuitem', {}, SLOW)
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual(
      ALL.filter((label) => expected.includes(label))
    )
  })
})
