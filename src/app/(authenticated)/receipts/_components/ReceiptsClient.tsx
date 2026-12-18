'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useState, useEffect, useRef, ChangeEvent, type Dispatch, type SetStateAction } from 'react'
import {
  type ReceiptWorkspaceData,
  type ReceiptWorkspaceFilters,
  type ClassificationRuleSuggestion,
} from '@/app/actions/receipts'
import type { ReceiptTransaction } from '@/types/database'
import { ReceiptStatStrip, type ReceiptStatChip } from './ui/ReceiptStatStrip'
import { ReceiptAlertsBar } from './ui/ReceiptAlertsBar'
import { ReceiptFilters } from './ui/ReceiptFilters'
import { ReceiptList } from './ui/ReceiptList'
import { RuleSuggestionCard } from './ui/RuleSuggestionCard'
import { CustomerPaymentsToConfirm } from './ui/CustomerPaymentsToConfirm'
import type { CustomerPaymentToConfirm } from '@/services/receipts/receiptPaymentConfirmations'
import { Card, CardBody } from '@/ds'

/** The customer payments waiting for a person, as the page read them. */
export interface ReceiptsToConfirm {
  items: CustomerPaymentToConfirm[]
  /** Set when the list could not be read: the "To confirm" chip then says so rather than vanish. */
  loadError: string | null
  /** The person may confirm them (`receipts:manage` and `invoices:edit`). */
  canConfirm: boolean
}

interface ReceiptsClientProps {
  initialData: ReceiptWorkspaceData
  availableCardMembers: string[]
  toConfirm: ReceiptsToConfirm
  /**
   * Payments in quarters already given to the accountant that changed since (late additions).
   * Undefined when this person cannot take packs; null when the count could not be read.
   */
  newForAccountant?: number | null
  /** `?view=confirm`: show the payments to confirm in place of the list. */
  view?: 'confirm' | null
  initialFilters: {
    status: ReceiptWorkspaceFilters['status'] | 'all'
    direction: 'in' | 'out' | 'all'
    sourceType: 'bank' | 'amex' | 'all'
    cardMember: string
    showOnlyOutstanding: boolean
    groupByVendor: boolean
    missingVendorOnly: boolean
    missingExpenseOnly: boolean
    completedWithoutReceipt: boolean
    doneOnly?: boolean
    search: string
    month?: string
    sortBy?: ReceiptWorkspaceFilters['sortBy']
    sortDirection?: 'asc' | 'desc'
  }
}

const summaryStatusTotalsKey: Record<ReceiptTransaction['status'], 'pending' | 'completed' | 'autoCompleted' | 'noReceiptRequired' | 'cantFind'> = {
  pending: 'pending',
  completed: 'completed',
  auto_completed: 'autoCompleted',
  no_receipt_required: 'noReceiptRequired',
  cant_find: 'cantFind',
}

function updateSummaryForStatusChange(
  update: Dispatch<SetStateAction<ReceiptWorkspaceData['summary']>>,
  previousStatus?: ReceiptTransaction['status'],
  nextStatus?: ReceiptTransaction['status']
) {
  if (!previousStatus || !nextStatus || previousStatus === nextStatus) return
  const prevKey = summaryStatusTotalsKey[previousStatus]
  const nextKey = summaryStatusTotalsKey[nextStatus]
  if (prevKey === nextKey) return

  update(prev => ({
    ...prev,
    totals: {
      ...prev.totals,
      [prevKey]: Math.max(0, prev.totals[prevKey] - 1),
      [nextKey]: prev.totals[nextKey] + 1,
    },
  }))
}

export default function ReceiptsClient({ initialData, availableCardMembers, toConfirm, newForAccountant, view = null, initialFilters }: ReceiptsClientProps) {
  const router = useRouter()
  const searchParams = useSearchParams()

  const { knownVendors, availableMonths, pagination } = initialData
  const [transactions, setTransactions] = useState(initialData.transactions)
  const [summary, setSummary] = useState(initialData.summary)
  const [pendingRuleSuggestion, setPendingRuleSuggestion] = useState<ClassificationRuleSuggestion | null>(null)

  useEffect(() => {
    setTransactions(initialData.transactions)
  }, [initialData.transactions])

  useEffect(() => {
    setSummary(initialData.summary)
  }, [initialData.summary])

  // Sorting Logic
  type SortColumn = NonNullable<ReceiptWorkspaceFilters['sortBy']>
  const defaultSortColumn: SortColumn = !initialFilters.month ? 'amount_total' : 'transaction_date'
  const defaultSort = { column: defaultSortColumn, direction: 'desc' } as const
  const currentSortBy = (initialFilters.sortBy ?? defaultSort.column) as SortColumn
  const currentSortDirection = initialFilters.sortDirection ?? defaultSort.direction

  function updateQuery(next: Record<string, string | null>) {
    const params = new URLSearchParams(searchParams.toString())
    Object.entries(next).forEach(([key, value]) => {
      if (value === null || value === '' || value === 'all') {
        params.delete(key)
      } else {
        params.set(key, value)
      }
    })
    // If we are not explicitly setting the page, reset it when filters change
    if (!next.page) {
      params.delete('page')
    }
    const query = params.toString()
    router.replace(`/receipts${query ? `?${query}` : ''}`, { scroll: false })
  }

  function handlePageChange(newPage: number) {
    updateQuery({ page: newPage.toString() })
  }

  function applySort(column: SortColumn, direction: 'asc' | 'desc') {
    const isDefault = column === defaultSort.column && direction === defaultSort.direction
    updateQuery({
      sort: isDefault ? null : column,
      sortDirection: isDefault ? null : direction,
    })
  }

  function handleSort(column: SortColumn) {
    let nextDirection: 'asc' | 'desc' = (column === 'transaction_date' || column === 'amount_total') ? 'desc' : 'asc'
    if (currentSortBy === column) {
      nextDirection = currentSortDirection === 'asc' ? 'desc' : 'asc'
    }
    applySort(column, nextDirection)
  }

  function handleMobileSortChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value
    if (!value) return
    const [column, direction] = value.split(':') as [SortColumn, 'asc' | 'desc']
    applySort(column, direction)
  }

  // Where each row that left the list used to sit, so it can be put back in the same place.
  const removedPositions = useRef(new Map<string, number>())

  useEffect(() => {
    removedPositions.current.clear()
  }, [initialData.transactions])

  // Optimistic State Updates
  function handleTransactionChange(updated: typeof transactions[number], previousStatus?: ReceiptTransaction['status']) {
    setTransactions((prev) => {
      if (prev.some((tx) => tx.id === updated.id)) {
        return prev.map((tx) => (tx.id === updated.id ? updated : tx))
      }
      // The row had left the list (its new status no longer matched the filters) and the change
      // then failed on the server. It goes back where it was: it used to stay gone.
      const position = removedPositions.current.get(updated.id)
      removedPositions.current.delete(updated.id)
      const index = position === undefined ? prev.length : Math.min(position, prev.length)
      return [...prev.slice(0, index), updated, ...prev.slice(index)]
    })

    updateSummaryForStatusChange(setSummary, previousStatus, updated.status)
  }

  function handleTransactionRemove(
    id: string,
    previousStatus: ReceiptTransaction['status'],
    nextStatus?: ReceiptTransaction['status']
  ) {
    setTransactions((prev) => {
      const index = prev.findIndex((tx) => tx.id === id)
      if (index >= 0) removedPositions.current.set(id, index)
      return prev.filter((tx) => tx.id !== id)
    })
    updateSummaryForStatusChange(setSummary, previousStatus, nextStatus ?? previousStatus)
  }

  const totalPages = Math.ceil(pagination.total / pagination.pageSize)

  // Chips. Counts come from the optimistic `summary` state, so marking a payment moves them at
  // once. Unknown is shown as "?", never 0.
  const unknown = Boolean(summary.totalsUnavailable)
  const count = (value: number): number | string => (unknown ? '?' : value)
  const toConfirmFailed = toConfirm.loadError !== null
  const showToConfirmChip = toConfirm.items.length > 0 || toConfirmFailed
  // A stale `view=confirm` with nothing to confirm falls back to the list.
  const showingConfirm = view === 'confirm' && showToConfirmChip
  const noOtherFilter =
    !initialFilters.completedWithoutReceipt && !initialFilters.missingVendorOnly && !initialFilters.missingExpenseOnly
  const withoutReceipt = summary.completedWithoutReceipt

  const chips: ReceiptStatChip[] = [
    {
      id: 'outstanding',
      label: 'Outstanding',
      value: count(summary.totals.pending),
      href: '/receipts',
      active:
        !showingConfirm &&
        noOtherFilter &&
        initialFilters.showOnlyOutstanding &&
        (initialFilters.status ?? 'all') === 'all',
    },
    {
      id: 'cant-find',
      label: "Can't find",
      value: count(summary.totals.cantFind),
      href: '/receipts?status=cant_find',
      active: !showingConfirm && initialFilters.status === 'cant_find',
    },
    {
      id: 'done-no-receipt',
      label: 'Done, no receipt',
      value: withoutReceipt === null || withoutReceipt === undefined ? '?' : withoutReceipt,
      href: '/receipts?noReceipt=1',
      active: !showingConfirm && initialFilters.completedWithoutReceipt,
      tone: (withoutReceipt ?? 0) > 0 ? 'warning' : 'default',
    },
  ]
  if (showToConfirmChip) {
    chips.push({
      id: 'to-confirm',
      label: 'To confirm',
      value: toConfirmFailed ? '?' : toConfirm.items.length,
      href: '/receipts?view=confirm',
      active: showingConfirm,
      tone: toConfirmFailed ? 'danger' : 'warning',
    })
  }

  // A plain figure, not a filter: the late additions travel in the next accountant pack, opened
  // from the header. Shown when there are some, or as "?" when the count could not be read.
  if (newForAccountant !== undefined && newForAccountant !== 0) {
    chips.push({
      id: 'new-for-accountant',
      label: 'New for accountant',
      value: newForAccountant === null ? '?' : newForAccountant,
      hint: newForAccountant === null ? 'Could not load' : 'goes in the next accountant pack',
      tone: newForAccountant === null ? 'danger' : 'default',
    })
  }

  return (
    <>
      <ReceiptStatStrip chips={chips} label="Receipts summary" />

      <ReceiptAlertsBar summary={summary} aiStatus={initialData.aiStatus} />

      {pendingRuleSuggestion && (
        <RuleSuggestionCard suggestion={pendingRuleSuggestion} onDismiss={() => setPendingRuleSuggestion(null)} />
      )}

      {showingConfirm ? (
        <CustomerPaymentsToConfirm
          items={toConfirm.items}
          canConfirm={toConfirm.canConfirm}
          loadError={toConfirm.loadError}
        />
      ) : (
        <>
          <Card>
            <CardBody>
              <ReceiptFilters
                filters={initialFilters}
                availableMonths={availableMonths}
                availableCardMembers={availableCardMembers}
              />
            </CardBody>
          </Card>

          <ReceiptList
            transactions={transactions}
            vendorGroupTotals={initialData.vendorGroupTotals}
            knownVendors={knownVendors}
            filters={{
              sortBy: currentSortBy,
              sortDirection: currentSortDirection,
              status: initialFilters.status,
              showOnlyOutstanding: initialFilters.showOnlyOutstanding,
              groupByVendor: initialFilters.groupByVendor,
              missingVendorOnly: initialFilters.missingVendorOnly,
              missingExpenseOnly: initialFilters.missingExpenseOnly,
              completedWithoutReceipt: initialFilters.completedWithoutReceipt,
              doneOnly: initialFilters.doneOnly,
            }}
            onSort={handleSort}
            onMobileSort={handleMobileSortChange}
            onTransactionChange={handleTransactionChange}
            onTransactionRemove={handleTransactionRemove}
            onRuleSuggestion={setPendingRuleSuggestion}
            pagination={
              totalPages > 1
                ? {
                    page: pagination.page,
                    totalPages,
                    pageSize: pagination.pageSize,
                    totalItems: pagination.total,
                    onPageChange: handlePageChange,
                  }
                : undefined
            }
          />
        </>
      )}
    </>
  )
}
