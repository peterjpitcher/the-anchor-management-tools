import ReceiptsClient from './_components/ReceiptsClient'
import {
  getCustomerPaymentsToConfirm,
  currentUserCanGovernReceiptRules,
  getReceiptPackLateCount,
  getReceiptWorkspaceData,
  type ReceiptWorkspaceFilters,
} from '@/app/actions/receipts'
import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { ReceiptsPageChrome } from './_components/ReceiptsPageChrome'
import { ReceiptsHeaderActions } from './_components/ui/ReceiptsHeaderActions'

const STATUS_VALUES = new Set(['pending', 'completed', 'auto_completed', 'no_receipt_required', 'cant_find'])
const DIRECTION_VALUES = new Set(['in', 'out'])
const SORT_COLUMNS = new Set(['transaction_date', 'details', 'amount_in', 'amount_out', 'amount_total'])
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/
/** What getCustomerPaymentsToConfirm says when the list could not be read (not a permission refusal). */
const LOAD_FAILED = 'The customer payments to confirm could not be loaded.'

function resolveMonthParam(value?: string) {
  if (value && MONTH_PATTERN.test(value)) {
    return value
  }

  const now = new Date()
  const month = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `${now.getUTCFullYear()}-${month}`
}

type ReceiptsPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

export default async function ReceiptsPage({ searchParams }: ReceiptsPageProps) {
  const [canView, canExport, canManage] = await Promise.all([
    checkUserPermission('receipts', 'view'),
    checkUserPermission('receipts', 'export'),
    checkUserPermission('receipts', 'manage'),
  ])
  if (!canView) {
    redirect('/unauthorized')
  }

  const resolvedParams = searchParams ? await searchParams : {}

  const rawStatus = typeof resolvedParams?.status === 'string' ? resolvedParams.status : undefined
  const status = rawStatus && STATUS_VALUES.has(rawStatus) ? rawStatus as ReceiptWorkspaceFilters['status'] : 'all'

  const rawDirection = typeof resolvedParams?.direction === 'string' ? resolvedParams.direction : undefined
  const direction = rawDirection && DIRECTION_VALUES.has(rawDirection) ? rawDirection as 'in' | 'out' : 'all'

  const groupByVendorParam = typeof resolvedParams?.groupByVendor === 'string' ? resolvedParams.groupByVendor : undefined
  const groupByVendor = groupByVendorParam === '0' ? false : true
  const needsVendorParam = typeof resolvedParams?.needsVendor === 'string' ? resolvedParams.needsVendor : undefined
  const needsExpenseParam = typeof resolvedParams?.needsExpense === 'string' ? resolvedParams.needsExpense : undefined
  const missingVendorOnly = needsVendorParam === '1'
  const missingExpenseOnly = needsExpenseParam === '1'
  const completedWithoutReceipt = resolvedParams?.noReceipt === '1'
  const doneOnly = resolvedParams?.done === '1'
  const view = resolvedParams?.view === 'confirm' ? 'confirm' : null

  // The list shows pending transactions unless asked otherwise. The Needs Vendor and Needs
  // Expense tabs show every status: a completed transaction with no vendor still needs one.
  const outstandingParam = typeof resolvedParams?.outstanding === 'string' ? resolvedParams.outstanding : undefined
  const showOnlyOutstanding =
    outstandingParam === '1'
      ? true
      : outstandingParam === '0'
        ? false
        : !(missingVendorOnly || missingExpenseOnly || completedWithoutReceipt || doneOnly)
  const search = typeof resolvedParams?.search === 'string' ? resolvedParams.search : ''

  const rawSource = typeof resolvedParams?.source === 'string' ? resolvedParams.source : undefined
  const sourceType = rawSource === 'bank' || rawSource === 'amex' ? rawSource : 'all'

  const cardMember = sourceType === 'amex' && typeof resolvedParams?.cardMember === 'string' ? resolvedParams.cardMember : undefined

  const rawSort = typeof resolvedParams?.sort === 'string' ? resolvedParams.sort : undefined
  const sortByFromQuery = rawSort && SORT_COLUMNS.has(rawSort) ? rawSort as ReceiptWorkspaceFilters['sortBy'] : undefined
  const rawSortDirection = typeof resolvedParams?.sortDirection === 'string' ? resolvedParams.sortDirection : undefined
  const sortDirectionFromQuery = rawSortDirection === 'asc' || rawSortDirection === 'desc' ? rawSortDirection : undefined

  const rawMonth = typeof resolvedParams?.month === 'string' ? resolvedParams.month : undefined

  let month: string | undefined
  if (rawMonth) {
    month = resolveMonthParam(rawMonth)
  }

  const defaultSortBy: ReceiptWorkspaceFilters['sortBy'] = !month ? 'amount_total' : 'transaction_date'
  const sortBy = sortByFromQuery ?? defaultSortBy
  const sortDirection = sortDirectionFromQuery ?? 'desc'

  // Anything that is not a whole number above zero is page one. `?page=abc` used to reach the
  // database as "not a number" and crash the page.
  const rawPage = typeof resolvedParams?.page === 'string' ? resolvedParams.page : undefined
  const parsedPage = rawPage && /^\d{1,6}$/.test(rawPage) ? Number.parseInt(rawPage, 10) : 1
  const page = parsedPage >= 1 ? parsedPage : 1

  let filters: ReceiptWorkspaceFilters = {
    status: status !== 'all' ? status : undefined,
    direction: direction !== 'all' ? direction : undefined,
    search: search ? search : undefined,
    showOnlyOutstanding,
    groupByVendor,
    missingVendorOnly: missingVendorOnly ? true : undefined,
    missingExpenseOnly: missingExpenseOnly ? true : undefined,
    completedWithoutReceipt: completedWithoutReceipt ? true : undefined,
    doneOnly: doneOnly ? true : undefined,
    sourceType: sourceType !== 'all' ? sourceType : undefined,
    cardMember: cardMember || undefined,
    month,
    // The rules live on the Rules tab: this page does not load them.
    includeRules: false,
    sortBy,
    sortDirection,
    page,
  }

  // None of the other reads depends on the workspace data, so all three run together.
  // The late-additions count and the super admin check only matter to someone who can take packs.
  const [firstData, paymentsToConfirm, canEditInvoices, lateCount, isSuperAdmin] = await Promise.all([
    getReceiptWorkspaceData(filters),
    getCustomerPaymentsToConfirm(),
    checkUserPermission('invoices', 'edit'),
    canExport ? getReceiptPackLateCount() : Promise.resolve({ count: null }),
    canExport ? currentUserCanGovernReceiptRules() : Promise.resolve(false),
  ])
  let data = firstData

  if (
    !rawMonth &&
    month &&
    data.transactions.length === 0 &&
    data.availableMonths.length > 0 &&
    !data.availableMonths.includes(month)
  ) {
    const fallbackMonth = data.availableMonths[0]
    filters = {
      ...filters,
      month: fallbackMonth,
    }
    data = await getReceiptWorkspaceData(filters)
  }

  return (
    <ReceiptsPageChrome
      subtitle={
        missingVendorOnly
          ? 'Needs Vendor: transactions still waiting for a vendor'
          : missingExpenseOnly
            ? 'Needs Expense: transactions still waiting for an expense category'
            : completedWithoutReceipt
              ? 'Completed without a receipt: add the receipt, or say why there is none'
              : 'Receipts: payments that need a receipt, a reason or a decision'
      }
      navState={{ view: 'workspace' }}
      canManage={canManage}
      headerActions={
        <ReceiptsHeaderActions canExport={canExport} isSuperAdmin={isSuperAdmin} lastImport={data.summary.lastImport ?? null} />
      }
    >
      <ReceiptsClient
        initialData={data}
        view={view}
        newForAccountant={canExport ? lateCount.count : undefined}
        toConfirm={{
          items: paymentsToConfirm.items,
          loadError: paymentsToConfirm.error === LOAD_FAILED ? paymentsToConfirm.error : null,
          canConfirm: canManage && canEditInvoices,
        }}
        availableCardMembers={data.availableCardMembers}
        initialFilters={{
          status,
          direction,
          search,
          showOnlyOutstanding,
          groupByVendor,
          missingVendorOnly,
          missingExpenseOnly,
          completedWithoutReceipt,
          doneOnly,
          sourceType,
          cardMember: cardMember ?? '',
          month: filters.month ?? month,
          sortBy,
          sortDirection,
        }}
      />
    </ReceiptsPageChrome>
  )
}
