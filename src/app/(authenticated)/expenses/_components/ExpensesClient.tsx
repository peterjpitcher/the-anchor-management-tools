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
  TablePagination,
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

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface ExpensesClientProps {
  initialExpenses: Expense[]
  /** How many expenses match the initial filters (initialExpenses is the first page of them). */
  initialTotal?: number
  initialPageSize?: number
  initialStats: ExpenseStats
  /** The dates the server already applied to initialExpenses (from the page address). */
  initialFilters?: ExpenseFilters
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ExpensesClient({
  initialExpenses,
  initialTotal,
  initialPageSize,
  initialStats,
  initialFilters,
}: ExpensesClientProps): React.JSX.Element {
  const [expenses, setExpenses] = useState<Expense[]>(initialExpenses)
  const [total, setTotal] = useState<number>(initialTotal ?? initialExpenses.length)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(initialPageSize ?? Math.max(initialExpenses.length, 1))
  // Only the newest request may set the list, so a slow early answer cannot replace a later one.
  const requestSeq = useRef(0)
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (searchTimer.current) clearTimeout(searchTimer.current)
  }, [])
  const [stats, setStats] = useState<ExpenseStats>(initialStats)
  // The server has already applied these filters to initialExpenses, so nothing is refetched on mount.
  const [filters, setFilters] = useState<ExpenseFilters>(() => ({
    dateFrom: initialFilters?.dateFrom,
    dateTo: initialFilters?.dateTo,
  }))
  const [isPending, startTransition] = useTransition()

  // Modal state
  const [showForm, setShowForm] = useState(false)
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null)
  const [editingFiles, setEditingFiles] = useState<ExistingFile[]>([])
  const [createdExpenseId, setCreatedExpenseId] = useState<string | null>(null)
  // The form saves and uploads itself; the Modal footer's buttons show that it is busy.
  const [formBusy, setFormBusy] = useState(false)

  // File viewer state
  const [viewerFiles, setViewerFiles] = useState<ExpenseFile[]>([])
  const [viewerOpen, setViewerOpen] = useState(false)
  const [viewerIndex, setViewerIndex] = useState(0)

  // One page of the list, read on the server with the filters applied there.
  const loadPage = useCallback((nextFilters: ExpenseFilters, nextPage: number) => {
    const seq = ++requestSeq.current
    startTransition(async () => {
      const result = await getExpenses({ ...nextFilters, page: nextPage })
      if (seq !== requestSeq.current) return
      if (result.success && result.data) {
        // A delete can leave the current page past the end: go back to the last page that exists.
        const matched = result.total ?? result.data.length
        const size = result.pageSize ?? pageSize
        const lastPage = Math.max(1, Math.ceil(matched / Math.max(size, 1)))
        if (result.data.length === 0 && nextPage > lastPage) {
          loadPage(nextFilters, lastPage)
          return
        }
        setExpenses(result.data)
        setTotal(result.total ?? result.data.length)
        if (result.pageSize) setPageSize(result.pageSize)
        setPage(result.page ?? nextPage)
      }
    })
  }, [])

  // Data refresh
  const refreshData = useCallback(() => {
    loadPage(filters, page)
    startTransition(async () => {
      const statsResult = await getExpenseStats()
      if (statsResult.success && statsResult.data) setStats(statsResult.data)
    })
  }, [filters, page, loadPage])

  // Filter handlers. A new filter goes back to page 1; typing in the company box waits for a
  // pause so each keystroke is not its own request.
  const handleFilterChange = useCallback(
    (newFilters: Partial<ExpenseFilters>) => {
      const merged = { ...filters, ...newFilters }
      setFilters(merged)
      setPage(1)
      if (searchTimer.current) clearTimeout(searchTimer.current)
      if ('companySearch' in newFilters) {
        searchTimer.current = setTimeout(() => loadPage(merged, 1), 300)
      } else {
        loadPage(merged, 1)
      }
    },
    [filters, loadPage]
  )

  const handlePageChange = useCallback(
    (nextPage: number) => {
      setPage(nextPage)
      loadPage(filters, nextPage)
    },
    [filters, loadPage]
  )

  // CRUD handlers
  const handleCreate = useCallback(async () => {
    setEditingExpense(null)
    setEditingFiles([])
    setCreatedExpenseId(null)
    setShowForm(true)
  }, [])

  const handleEdit = useCallback(async (expense: Expense) => {
    setEditingExpense(expense)
    setCreatedExpenseId(null)
    const result = await getExpenseFiles(expense.id)
    if (result.success && result.data) {
      setEditingFiles(result.data.map((f) => ({
        id: f.id, file_name: f.file_name, mime_type: f.mime_type, signed_url: f.signed_url,
      })))
    } else {
      setEditingFiles([])
    }
    setShowForm(true)
  }, [])

  const handleSubmit = useCallback(
    async (data: ExpenseFormData): Promise<{ success?: boolean; error?: string; createdId?: string }> => {
      if (editingExpense) {
        const result = await updateExpense({ ...data, id: editingExpense.id })
        if (result.success) { refreshData(); setShowForm(false) }
        return result
      } else {
        const result = await createExpense(data)
        if (result.success && result.data) {
          setCreatedExpenseId(result.data.id)
          refreshData()
          return { success: true, createdId: result.data.id }
        }
        return { success: result.success, error: result.error }
      }
    },
    [editingExpense, refreshData]
  )

  const handleUploadFiles = useCallback(
    async (files: File[], expenseId?: string): Promise<{ success?: boolean; error?: string }> => {
      const targetId = expenseId ?? editingExpense?.id ?? createdExpenseId
      if (!targetId) return { error: 'No expense to attach files to' }
      const formData = new FormData()
      formData.set('expense_id', targetId)
      for (const file of files) formData.append('file', file)
      const result = await uploadExpenseFile(formData)
      if (result.success) { refreshData(); setShowForm(false) }
      return { success: result.success, error: result.error }
    },
    [editingExpense, createdExpenseId, refreshData]
  )

  const handleDeleteFile = useCallback(
    async (fileId: string): Promise<{ success?: boolean; error?: string }> => {
      const result = await deleteExpenseFile(fileId)
      if (result.success) {
        setEditingFiles((prev) => prev.filter((f) => f.id !== fileId))
        refreshData()
      }
      return result
    },
    [refreshData]
  )

  const [expensePendingDelete, setExpensePendingDelete] = useState<Expense | null>(null)

  const handleDeleteExpense = useCallback(
    async (id: string) => {
      const result = await deleteExpense(id)
      if (result.success) refreshData()
    },
    [refreshData]
  )

  // File viewer
  const handleViewFiles = useCallback(async (expenseId: string) => {
    const result = await getExpenseFiles(expenseId)
    if (result.success && result.data && result.data.length > 0) {
      setViewerFiles(result.data)
      setViewerIndex(0)
      setViewerOpen(true)
    }
  }, [])

  const handleViewerDelete = useCallback(
    async (fileId: string): Promise<{ error?: string }> => {
      const result = await deleteExpenseFile(fileId)
      if (result.success) {
        setViewerFiles((prev) => prev.filter((f) => f.id !== fileId))
        refreshData()
        return {}
      }
      return { error: result.error }
    },
    [refreshData]
  )

  const hasActiveFilters = Boolean(filters.dateFrom || filters.dateTo || filters.companySearch)
  const highestSupplierSpend = Math.max(...stats.supplierSpend.map((row) => row.amount), 0)

  // Each page opens newest first, as the list always has. A header click sorts the current page.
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
    {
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
    },
  ]

  return (
    <PageLayout
      {...EXPENSES_LIST_LAYOUT}
      headerActions={
        <Button variant="primary" size="sm" onClick={handleCreate}>
          New Expense
        </Button>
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
              value={filters.companySearch ?? ''}
              onChange={(e) => handleFilterChange({ companySearch: e.target.value || undefined })}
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
                      : 'Use New Expense to add one.'
                  }
                />
              )
            ) : (
              <DataTable
                data={expensesByDate}
                columns={expenseColumns}
                getRowKey={expenseRowKey}
                onRowClick={(expense) => { void handleEdit(expense) }}
                clickableRows
                bordered={false}
              />
            )}
            {total > pageSize && (
              <TablePagination
                page={page}
                totalPages={Math.max(1, Math.ceil(total / pageSize))}
                onPageChange={handlePageChange}
                pageSize={pageSize}
                totalItems={total}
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
      {showForm && (
        <Modal
          open
          onClose={() => setShowForm(false)}
          title={editingExpense ? 'Edit Expense' : 'New Expense'}
          width="lg"
          footer={
            <>
              <Button type="button" variant="secondary" onClick={() => setShowForm(false)} disabled={formBusy}>
                Cancel
              </Button>
              <Button type="submit" form={EXPENSE_FORM_ID} variant="primary" loading={formBusy}>
                {editingExpense ? 'Save Changes' : 'Create Expense'}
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
            onSubmit={handleSubmit}
            onUploadFiles={handleUploadFiles}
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
          onDelete={handleViewerDelete}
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
