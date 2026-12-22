'use client'

import { useState, useCallback, useTransition, useMemo, useRef, useEffect } from 'react'
import {
  Button,
  Input,
  Card,
  CardHeader,
  CardBody,
  ConfirmDialog,
  DataTable,
  Stat,
  StatGrid,
  Empty,
  Icon,
  PageLayout,
  PageLoading,
  ProgressBar,
  Modal,
  IconButton,
  RowActions,
  toast,
  type Column,
} from '@/ds'
import { formatDateInLondon } from '@/lib/dateUtils'
import {
  getExpenses,
  getExpenseStats,
  getExpenseFiles,
  createExpense,
  updateExpense,
  deleteExpense,
  uploadExpenseFile,
  deleteExpenseFile,
  type Expense,
  type ExpenseStats,
  type ExpenseFile,
  type ExpenseFilters,
} from '@/app/actions/expenses'
import { ExpenseForm, type ExpenseFormData, type ExistingFile } from './ExpenseForm'
import { ExpenseFileViewer } from './ExpenseFileViewer'
import { EXPENSES_LIST_LAYOUT } from '../_shared/nav'

/** The Modal footer's submit button names the expense form by this id. */
const EXPENSE_FORM_ID = 'expense-form'

// ---------------------------------------------------------------------------
// Formatters
// ---------------------------------------------------------------------------

const formatCurrency = (value: number): string =>
  new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(value)

// Module level so DataTable gets the same function on every render.
const expenseRowKey = (expense: Expense): string => expense.id

/** How long the company search waits after the last keystroke before it reads the list. */
const COMPANY_SEARCH_DEBOUNCE_MS = 300

/**
 * Keeps the list filters in the address (from, to, company) without a navigation, so a reload or a
 * shared link shows the same list. The page reads the same three parameters on the server.
 */
function writeFiltersToAddress(filters: ExpenseFilters): void {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  const entries: Array<[string, string | undefined]> = [
    ['from', filters.dateFrom],
    ['to', filters.dateTo],
    ['company', filters.companySearch?.trim() || undefined],
  ]
  for (const [name, value] of entries) {
    if (value) params.set(name, value)
    else params.delete(name)
  }
  const query = params.toString()
  window.history.replaceState(window.history.state, '', query ? `${window.location.pathname}?${query}` : window.location.pathname)
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface ExpensesClientProps {
  initialExpenses: Expense[]
  initialStats: ExpenseStats
  /** The filters the server already applied to initialExpenses (from the page address). */
  initialFilters?: ExpenseFilters
  /** Whether the user may add, change and delete expenses. View-only users see the list and receipts. */
  canManage?: boolean
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ExpensesClient({
  initialExpenses,
  initialStats,
  initialFilters,
  canManage = false,
}: ExpensesClientProps): React.JSX.Element {
  const [expenses, setExpenses] = useState<Expense[]>(initialExpenses)
  const [stats, setStats] = useState<ExpenseStats>(initialStats)
  // The server has already applied these filters to initialExpenses, so nothing is refetched on mount.
  const [filters, setFilters] = useState<ExpenseFilters>(() => ({
    dateFrom: initialFilters?.dateFrom,
    dateTo: initialFilters?.dateTo,
    companySearch: initialFilters?.companySearch,
  }))
  // What is typed in the company box; the filter follows it after a pause.
  const [companyInput, setCompanyInput] = useState(initialFilters?.companySearch ?? '')
  const [isPending, startTransition] = useTransition()
  // Each list read takes a number; a reply that is not the latest is ignored, so a slow early
  // reply can never overwrite a later one.
  const listRequestRef = useRef(0)

  // Modal state
  const [showForm, setShowForm] = useState(false)
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null)
  const [editingFiles, setEditingFiles] = useState<ExistingFile[]>([])
  const [editingFilesLoading, setEditingFilesLoading] = useState(false)
  // Which expense the open form's receipts are being loaded for, so a late reply for an
  // expense that is no longer open is dropped.
  const filesRequestRef = useRef<string | null>(null)
  // Set once the form has created its expense. From then on the form saves to that expense, so a
  // second click (say, to retry a failed upload) updates it instead of creating a duplicate.
  const [createdExpenseId, setCreatedExpenseId] = useState<string | null>(null)
  // The form saves and uploads itself; the Modal footer's buttons show that it is busy.
  const [formBusy, setFormBusy] = useState(false)

  // File viewer state
  const [viewerFiles, setViewerFiles] = useState<ExpenseFile[]>([])
  const [viewerOpen, setViewerOpen] = useState(false)
  const [viewerIndex, setViewerIndex] = useState(0)

  /** Reads the list for these filters; a reply that has been overtaken by a later read is dropped. */
  const loadExpenses = useCallback((nextFilters: ExpenseFilters) => {
    const requestId = ++listRequestRef.current
    startTransition(async () => {
      try {
        const result = await getExpenses(nextFilters)
        if (requestId !== listRequestRef.current) return
        if (result.success && result.data) setExpenses(result.data)
        else toast.error(result.error ?? 'Failed to load expenses')
      } catch {
        if (requestId === listRequestRef.current) toast.error('Failed to load expenses')
      }
    })
  }, [])

  // Data refresh
  const refreshData = useCallback(() => {
    loadExpenses(filters)
    void getExpenseStats()
      .then((statsResult) => {
        if (statsResult.success && statsResult.data) setStats(statsResult.data)
        else toast.error(statsResult.error ?? 'Failed to load expense totals')
      })
      .catch(() => toast.error('Failed to load expense totals'))
  }, [filters, loadExpenses])

  // Filter handlers
  const handleFilterChange = useCallback(
    (newFilters: Partial<ExpenseFilters>) => {
      const merged = { ...filters, ...newFilters }
      setFilters(merged)
      writeFiltersToAddress(merged)
      loadExpenses(merged)
    },
    [filters, loadExpenses]
  )

  // The company box filters after a pause in typing, not on every keystroke.
  useEffect(() => {
    const term = companyInput.trim() || undefined
    if (term === (filters.companySearch?.trim() || undefined)) return
    const timer = setTimeout(() => handleFilterChange({ companySearch: term }), COMPANY_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [companyInput, filters.companySearch, handleFilterChange])

  // CRUD handlers
  /** Loads the receipts shown in the open form, dropping the reply if another expense was opened since. */
  const loadEditingFiles = useCallback(async (expenseId: string): Promise<void> => {
    filesRequestRef.current = expenseId
    setEditingFilesLoading(true)
    try {
      const result = await getExpenseFiles(expenseId)
      if (filesRequestRef.current !== expenseId) return
      if (result.success && result.data) {
        setEditingFiles(result.data.map((f) => ({
          id: f.id, file_name: f.file_name, mime_type: f.mime_type, signed_url: f.signed_url,
        })))
      } else {
        toast.error(result.error ?? 'Failed to load receipts')
      }
    } catch {
      if (filesRequestRef.current === expenseId) toast.error('Failed to load receipts')
    } finally {
      if (filesRequestRef.current === expenseId) setEditingFilesLoading(false)
    }
  }, [])

  const closeForm = useCallback(() => {
    filesRequestRef.current = null
    setEditingFilesLoading(false)
    setShowForm(false)
  }, [])

  const handleCreate = useCallback(() => {
    filesRequestRef.current = null
    setEditingExpense(null)
    setEditingFiles([])
    setEditingFilesLoading(false)
    setCreatedExpenseId(null)
    setShowForm(true)
  }, [])

  // The form opens straight away; its receipts load inside it.
  const handleEdit = useCallback((expense: Expense) => {
    setEditingExpense(expense)
    setCreatedExpenseId(null)
    setEditingFiles([])
    setShowForm(true)
    void loadEditingFiles(expense.id)
  }, [loadEditingFiles])

  // Saves the fields. Once an expense exists (being edited, or created by an earlier click of this
  // form) it is updated, never created again. The modal stays open until the form says it is done.
  const handleSubmit = useCallback(
    async (data: ExpenseFormData): Promise<{ success?: boolean; error?: string; expenseId?: string }> => {
      const existingId = editingExpense?.id ?? createdExpenseId
      try {
        if (existingId) {
          const result = await updateExpense({ ...data, id: existingId })
          if (!result.success) return { error: result.error ?? 'Failed to update expense' }
          return { success: true, expenseId: existingId }
        }
        const result = await createExpense(data)
        if (result.success && result.data) {
          setCreatedExpenseId(result.data.id)
          return { success: true, expenseId: result.data.id }
        }
        return { error: result.error ?? 'Failed to create expense' }
      } catch {
        return { error: 'Failed to save expense. Check your connection and try again.' }
      }
    },
    [editingExpense, createdExpenseId]
  )

  // One file per call: the server accepts a request of up to 20MB, so several receipts in one
  // request could go over it even when each one is within the limit.
  const handleUploadFile = useCallback(
    async (file: File, expenseId: string): Promise<{ success?: boolean; error?: string }> => {
      const formData = new FormData()
      formData.set('expense_id', expenseId)
      formData.append('file', file)
      try {
        const result = await uploadExpenseFile(formData)
        return { success: result.success, error: result.error }
      } catch {
        return { error: `Failed to upload "${file.name}". It may be too large.` }
      }
    },
    []
  )

  // Called by the form after it has saved and uploaded. `complete` is false when a receipt failed:
  // the expense is saved, so the list is refreshed, but the form stays open to show the error.
  const handleSaved = useCallback(
    ({ expenseId, complete }: { expenseId: string; complete: boolean }) => {
      refreshData()
      if (complete) {
        toast.success(editingExpense ? 'Expense updated' : 'Expense saved')
        closeForm()
      } else {
        void loadEditingFiles(expenseId)
      }
    },
    [editingExpense, refreshData, closeForm, loadEditingFiles]
  )

  const handleDeleteFile = useCallback(
    async (fileId: string): Promise<{ success?: boolean; error?: string }> => {
      try {
        const result = await deleteExpenseFile(fileId)
        if (result.success) {
          setEditingFiles((prev) => prev.filter((f) => f.id !== fileId))
          toast.success('Receipt deleted')
          refreshData()
        }
        return result
      } catch {
        return { error: 'Failed to delete receipt' }
      }
    },
    [refreshData]
  )

  const [expensePendingDelete, setExpensePendingDelete] = useState<Expense | null>(null)

  const handleDeleteExpense = useCallback(
    async (id: string) => {
      try {
        const result = await deleteExpense(id)
        if (result.success) {
          toast.success('Expense deleted')
          refreshData()
        } else {
          toast.error(result.error ?? 'Failed to delete expense')
        }
      } catch {
        toast.error('Failed to delete expense')
      }
    },
    [refreshData]
  )

  // File viewer
  const handleViewFiles = useCallback(async (expenseId: string) => {
    try {
      const result = await getExpenseFiles(expenseId)
      if (!result.success) {
        toast.error(result.error ?? 'Failed to load receipts')
        return
      }
      if (!result.data || result.data.length === 0) {
        toast.error('No receipts found for this expense')
        return
      }
      setViewerFiles(result.data)
      setViewerIndex(0)
      setViewerOpen(true)
    } catch {
      toast.error('Failed to load receipts')
    }
  }, [])

  const handleViewerDelete = useCallback(
    async (fileId: string): Promise<{ error?: string }> => {
      try {
        const result = await deleteExpenseFile(fileId)
        if (result.success) {
          setViewerFiles((prev) => prev.filter((f) => f.id !== fileId))
          toast.success('Receipt deleted')
          refreshData()
          return {}
        }
        return { error: result.error ?? 'Failed to delete receipt' }
      } catch {
        return { error: 'Failed to delete receipt' }
      }
    },
    [refreshData]
  )

  const hasActiveFilters = Boolean(filters.dateFrom || filters.dateTo || filters.companySearch)
  const highestSupplierSpend = Math.max(...stats.supplierSpend.map((row) => row.amount), 0)

  // The list opens newest first, as it always has. DataTable sorts from there when a header is
  // clicked (it used to be the compat SortableHeader with the useSort hook).
  const expensesByDate = useMemo(
    () => [...expenses].sort((a, b) => b.expense_date.localeCompare(a.expense_date)),
    [expenses],
  )

  const expenseColumns: Column<Expense>[] = [
    {
      key: 'date',
      header: 'Date',
      sortable: true,
      sortFn: (a, b) => a.expense_date.localeCompare(b.expense_date),
      cell: (expense) => (
        <span className="text-text-muted">
          {formatDateInLondon(expense.expense_date, { day: 'numeric', month: 'short', year: 'numeric' })}
        </span>
      ),
    },
    {
      key: 'company',
      header: 'Company',
      sortable: true,
      sortFn: (a, b) => a.company_ref.localeCompare(b.company_ref),
      cell: (expense) => expense.company_ref,
    },
    {
      key: 'justification',
      header: 'Justification',
      sortable: true,
      sortFn: (a, b) => a.justification.localeCompare(b.justification),
      className: 'hidden sm:table-cell',
      cell: (expense) => (
        <span className="block max-w-[200px] truncate text-text-muted">{expense.justification}</span>
      ),
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      sortable: true,
      sortFn: (a, b) => a.amount - b.amount,
      cell: (expense) => <span className="font-medium tabular-nums">{formatCurrency(expense.amount)}</span>,
    },
    {
      key: 'vat',
      header: 'VAT',
      align: 'right',
      sortable: true,
      sortFn: (a, b) => a.vat_amount - b.vat_amount,
      className: 'hidden md:table-cell',
      cell: (expense) => (
        <span className="text-text-muted tabular-nums">
          {expense.vat_applicable ? formatCurrency(expense.vat_amount) : '-'}
        </span>
      ),
    },
    {
      key: 'receipt',
      header: 'Receipt',
      align: 'center',
      cell: (expense) =>
        expense.file_count > 0 ? (
          <IconButton
            type="button"
            size="sm"
            onClick={(e) => { e.stopPropagation(); handleViewFiles(expense.id) }}
            className="text-success hover:text-success-fg"
            label={`View ${expense.file_count} receipt(s)`}
            icon={<Icon name="check" size={20} />}
          />
        ) : (
          <span className="inline-flex text-danger">
            <Icon name="x" size={20} />
            <span className="sr-only">No receipt</span>
          </span>
        ),
    },
  ]
  if (canManage) {
    expenseColumns.push({
      key: 'actions',
      header: 'Actions',
      align: 'right',
      cell: (expense) => (
        <RowActions
          actions={[
            {
              key: 'delete',
              label: `Delete expense from ${expense.company_ref}`,
              icon: <Icon name="trash" size={16} />,
              tone: 'danger',
              onSelect: () => setExpensePendingDelete(expense),
            },
          ]}
        />
      ),
    })
  }

  return (
    <PageLayout
      {...EXPENSES_LIST_LAYOUT}
      headerActions={
        canManage ? (
          <Button variant="primary" size="sm" onClick={handleCreate}>
            New Expense
          </Button>
        ) : undefined
      }
    >
      {/* Stats row */}
      <StatGrid columns={3}>
        <Stat label="This Quarter" value={formatCurrency(stats.quarterTotal)} />
        <Stat label="VAT Reclaimable" value={formatCurrency(stats.vatReclaimable)} />
        <Stat
          label="Missing Receipts"
          value={String(stats.missingReceipts)}
          tone={stats.missingReceipts > 0 ? 'warning' : 'default'}
          hint={stats.missingReceipts > 0 ? 'Needs attention' : 'All receipts present'}
        />
      </StatGrid>

      {/* Two-column layout: table + sidebar */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_320px]">
        {/* Left: filters and the expense table */}
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <Input
              id="filter-from"
              label="From"
              type="date"
              value={filters.dateFrom ?? ''}
              onChange={(e) => handleFilterChange({ dateFrom: e.target.value || undefined })}
            />
            <Input
              id="filter-to"
              label="To"
              type="date"
              value={filters.dateTo ?? ''}
              onChange={(e) => handleFilterChange({ dateTo: e.target.value || undefined })}
            />
            <Input
              id="filter-company"
              label="Company"
              type="text"
              placeholder="Search..."
              value={companyInput}
              onChange={(e) => setCompanyInput(e.target.value)}
            />
          </div>

          <Card padding="none">
            {expenses.length === 0 ? (
              isPending ? (
                <PageLoading inline />
              ) : (
                <Empty
                  size="sm"
                  title={hasActiveFilters ? 'No expenses match these filters' : 'No expenses yet'}
                  description={
                    hasActiveFilters
                      ? 'Change or clear the filters to see more expenses.'
                      : canManage ? 'Use New Expense to add one.' : 'No expenses have been recorded.'
                  }
                />
              )
            ) : (
              <DataTable
                data={expensesByDate}
                columns={expenseColumns}
                getRowKey={expenseRowKey}
                onRowClick={canManage ? handleEdit : undefined}
                clickableRows={canManage}
                bordered={false}
              />
            )}
          </Card>
        </div>

        {/* Right: Supplier breakdown sidebar with ProgressBars */}
        <div>
          <Card>
            <CardHeader title="Supplier Spend" subtitle="This quarter" />
            <CardBody>
              {stats.supplierSpend.length === 0 ? (
                <Empty size="sm" title="No supplier spend for this period" description="No expenses were recorded this quarter." />
              ) : (
                <div className="space-y-4">
                  {stats.supplierSpend.map((row) => {
                    const pct = highestSupplierSpend > 0 ? Math.round((row.amount / highestSupplierSpend) * 100) : 0
                    return (
                      <div key={row.supplier}>
                        <div className="mb-1 flex items-center justify-between gap-3">
                          <span className="truncate text-xs font-medium text-text">{row.supplier}</span>
                          <span className="shrink-0 text-meta tabular-nums text-text-muted">
                            {formatCurrency(row.amount)}
                          </span>
                        </div>
                        <ProgressBar value={pct} tone="primary" label={`${row.supplier} spend`} />
                      </div>
                    )
                  })}
                </div>
              )}
            </CardBody>
          </Card>
        </div>
      </div>

      {/* Form modal: the DS Modal gives a mobile bottom-sheet, focus trap and Escape-to-close */}
      {showForm && canManage && (
        <Modal
          open
          onClose={closeForm}
          title={editingExpense || createdExpenseId ? 'Edit Expense' : 'New Expense'}
          width="lg"
          footer={
            <>
              <Button type="button" variant="secondary" onClick={closeForm} disabled={formBusy}>
                Cancel
              </Button>
              <Button type="submit" form={EXPENSE_FORM_ID} variant="primary" loading={formBusy}>
                {editingExpense || createdExpenseId ? 'Save Changes' : 'Create Expense'}
              </Button>
            </>
          }
        >
          <ExpenseForm
            initialData={
              editingExpense
                ? {
                    id: editingExpense.id,
                    expense_date: editingExpense.expense_date,
                    company_ref: editingExpense.company_ref,
                    justification: editingExpense.justification,
                    amount: editingExpense.amount,
                    vat_applicable: editingExpense.vat_applicable,
                    vat_amount: editingExpense.vat_amount,
                    notes: editingExpense.notes ?? '',
                  }
                : undefined
            }
            existingFiles={editingFiles}
            filesLoading={editingFilesLoading}
            onSubmit={handleSubmit}
            onUploadFile={handleUploadFile}
            onSaved={handleSaved}
            onDeleteFile={handleDeleteFile}
            formId={EXPENSE_FORM_ID}
            onBusyChange={setFormBusy}
          />
        </Modal>
      )}

      {/* File viewer */}
      {viewerOpen && viewerFiles.length > 0 && (
        <ExpenseFileViewer
          files={viewerFiles.map((f) => ({
            id: f.id, file_name: f.file_name, mime_type: f.mime_type, signed_url: f.signed_url,
          }))}
          initialIndex={viewerIndex}
          onClose={() => setViewerOpen(false)}
          onDelete={canManage ? handleViewerDelete : undefined}
        />
      )}

      <ConfirmDialog
        open={expensePendingDelete !== null}
        title="Delete Expense"
        message="Delete this expense and all attached receipts?"
        confirmLabel="Delete"
        tone="danger"
        onConfirm={async () => {
          if (expensePendingDelete) await handleDeleteExpense(expensePendingDelete.id)
        }}
        onClose={() => setExpensePendingDelete(null)}
      />
    </PageLayout>
  )
}
