import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  getExpenses: vi.fn(),
  getExpenseStats: vi.fn(),
  getExpenseFiles: vi.fn(),
  createExpense: vi.fn(),
  updateExpense: vi.fn(),
  deleteExpense: vi.fn(),
  uploadExpenseFile: vi.fn(),
  deleteExpenseFile: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/expenses',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/actions/expenses', () => ({
  getExpenses: mocks.getExpenses,
  getExpenseStats: mocks.getExpenseStats,
  getExpenseFiles: mocks.getExpenseFiles,
  createExpense: mocks.createExpense,
  updateExpense: mocks.updateExpense,
  deleteExpense: mocks.deleteExpense,
  uploadExpenseFile: mocks.uploadExpenseFile,
  deleteExpenseFile: mocks.deleteExpenseFile,
}))
vi.mock('@/ds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/ds')>()
  return { ...actual, toast: { ...actual.toast, success: mocks.toastSuccess, error: mocks.toastError } }
})

import { ExpensesClient } from '@/app/(authenticated)/expenses/_components/ExpensesClient'
import type { Expense } from '@/app/actions/expenses'

const STATS = { quarterTotal: 0, vatReclaimable: 0, missingReceipts: 0, supplierSpend: [] }
const NEW_ID = '11111111-1111-4111-8111-111111111111'

const expense: Expense = {
  id: '22222222-2222-4222-8222-222222222222',
  expense_date: '2026-09-02',
  company_ref: 'Booker',
  justification: 'Bar stock top-up',
  amount: 120.5,
  vat_applicable: false,
  vat_amount: 0,
  notes: null,
  created_by: null,
  created_at: '2026-09-02T10:00:00Z',
  updated_at: '2026-09-02T10:00:00Z',
  file_count: 0,
}

function input(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement
}

function fillNewExpense(): void {
  fireEvent.change(input('expense_date'), { target: { value: '2026-12-01' } })
  fireEvent.change(input('company_ref'), { target: { value: 'Costco' } })
  fireEvent.change(input('justification'), { target: { value: 'Stock' } })
  fireEvent.change(input('amount'), { target: { value: '12.50' } })
}

function addFiles(files: File[]): void {
  const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(fileInput, { target: { files } })
}

async function submitForm(): Promise<void> {
  await act(async () => {
    fireEvent.submit(document.getElementById('expense-form') as HTMLFormElement)
  })
}

function openNewExpense(): void {
  fireEvent.click(screen.getAllByRole('button', { name: 'New Expense' })[0])
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getExpenses.mockResolvedValue({ success: true, data: [] })
  mocks.getExpenseStats.mockResolvedValue({ success: true, data: STATS })
  mocks.createExpense.mockResolvedValue({ success: true, data: { id: NEW_ID } })
  mocks.updateExpense.mockResolvedValue({ success: true })
  mocks.uploadExpenseFile.mockResolvedValue({ success: true, data: [] })
  mocks.getExpenseFiles.mockResolvedValue({ success: true, data: [] })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('ExpensesClient: saving', () => {
  it('closes the form and says so when a new expense has no receipts', async () => {
    render(<ExpensesClient initialExpenses={[]} initialStats={STATS} canManage />)
    openNewExpense()
    fillNewExpense()
    await submitForm()

    expect(mocks.createExpense).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.getElementById('expense-form')).toBeNull())
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Expense saved')
  })

  it('uploads each receipt in its own request', async () => {
    render(<ExpensesClient initialExpenses={[]} initialStats={STATS} canManage />)
    openNewExpense()
    fillNewExpense()
    addFiles([
      new File(['a'], 'one.jpg', { type: 'image/jpeg' }),
      new File(['b'], 'two.pdf', { type: 'application/pdf' }),
    ])
    await submitForm()

    expect(mocks.uploadExpenseFile).toHaveBeenCalledTimes(2)
    for (const [formData] of mocks.uploadExpenseFile.mock.calls) {
      expect((formData as FormData).getAll('file')).toHaveLength(1)
      expect((formData as FormData).get('expense_id')).toBe(NEW_ID)
    }
    await waitFor(() => expect(document.getElementById('expense-form')).toBeNull())
  })

  it('keeps the form open on a failed upload, and a retry updates the expense instead of creating another', async () => {
    mocks.uploadExpenseFile
      .mockResolvedValueOnce({ error: 'Failed to upload "one.jpg": storage down' })
      .mockResolvedValueOnce({ success: true, data: [] })
    render(<ExpensesClient initialExpenses={[]} initialStats={STATS} canManage />)
    openNewExpense()
    fillNewExpense()
    addFiles([new File(['a'], 'one.jpg', { type: 'image/jpeg' })])
    await submitForm()

    // Saved, but the receipt failed: the form stays open with the error and the file still pending.
    expect(mocks.createExpense).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Failed to upload "one.jpg": storage down')).toBeInTheDocument()
    expect(document.getElementById('expense-form')).not.toBeNull()
    expect(mocks.toastError).toHaveBeenCalled()

    await submitForm()

    expect(mocks.createExpense).toHaveBeenCalledTimes(1)
    expect(mocks.updateExpense).toHaveBeenCalledWith(expect.objectContaining({ id: NEW_ID }))
    expect(mocks.uploadExpenseFile).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(document.getElementById('expense-form')).toBeNull())
  })

  it('refuses a receipt too big for one request before sending it', async () => {
    render(<ExpensesClient initialExpenses={[]} initialStats={STATS} canManage />)
    openNewExpense()
    const big = new File(['x'], 'huge.jpg', { type: 'image/jpeg' })
    Object.defineProperty(big, 'size', { value: 19.5 * 1024 * 1024 })
    addFiles([big])

    expect(screen.getByText('"huge.jpg" exceeds 19MB limit')).toBeInTheDocument()
  })

  it('opens an existing expense straight away while its receipts load', async () => {
    let resolveFiles: (value: unknown) => void = () => {}
    mocks.getExpenseFiles.mockReturnValue(new Promise((resolve) => { resolveFiles = resolve }))
    render(<ExpensesClient initialExpenses={[expense]} initialStats={STATS} canManage />)

    fireEvent.click(screen.getByText('Booker'))

    expect(document.getElementById('expense-form')).not.toBeNull()
    expect(screen.getByText('Loading receipts...')).toBeInTheDocument()
    await act(async () => { resolveFiles({ success: true, data: [] }) })
    expect(screen.queryByText('Loading receipts...')).not.toBeInTheDocument()
  })
})

describe('ExpensesClient: view-only', () => {
  it('hides every control that changes an expense', () => {
    render(<ExpensesClient initialExpenses={[expense]} initialStats={STATS} />)

    expect(screen.queryByRole('button', { name: 'New Expense' })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Booker'))
    expect(document.getElementById('expense-form')).toBeNull()
  })
})

describe('ExpensesClient: company search', () => {
  it('waits for a pause in typing and ignores a reply that has been overtaken', async () => {
    vi.useFakeTimers()
    const replies: Array<(value: unknown) => void> = []
    mocks.getExpenses.mockImplementation(() => new Promise((resolve) => { replies.push(resolve) }))
    render(<ExpensesClient initialExpenses={[expense]} initialStats={STATS} />)
    const search = input('filter-company')

    fireEvent.change(search, { target: { value: 'C' } })
    fireEvent.change(search, { target: { value: 'Co' } })
    fireEvent.change(search, { target: { value: 'Cos' } })
    expect(mocks.getExpenses).not.toHaveBeenCalled()

    await act(async () => { vi.advanceTimersByTime(300) })
    expect(mocks.getExpenses).toHaveBeenCalledTimes(1)
    expect(mocks.getExpenses).toHaveBeenLastCalledWith(expect.objectContaining({ companySearch: 'Cos' }))
    expect(window.location.search).toContain('company=Cos')

    fireEvent.change(search, { target: { value: 'Cost' } })
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(mocks.getExpenses).toHaveBeenCalledTimes(2)

    // The later read answers first; the earlier, slower reply must not overwrite it.
    await act(async () => { replies[1]({ success: true, data: [{ ...expense, id: 'b', company_ref: 'Costco' }] }) })
    await act(async () => { replies[0]({ success: true, data: [{ ...expense, id: 'a', company_ref: 'Cosmo' }] }) })

    expect(screen.getByText('Costco')).toBeInTheDocument()
    expect(screen.queryByText('Cosmo')).not.toBeInTheDocument()
  })
})
