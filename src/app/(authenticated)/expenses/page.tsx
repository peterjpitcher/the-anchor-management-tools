import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getExpenses, getExpenseStats, type ExpenseFilters } from '@/app/actions/expenses'
import { isValidIsoDate } from '@/lib/dateUtils'
import { Alert, PageLayout } from '@/ds'
import { EXPENSES_LIST_LAYOUT } from './_shared/nav'
import { ExpensesClient } from './_components/ExpensesClient'

interface ExpensesPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

/** A `from` or `to` date in the address, or undefined when it is missing or not a real date. */
function readDateParam(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value[0] : value
  return text && isValidIsoDate(text) ? text : undefined
}

/** The company search in the address, trimmed and capped, or undefined when there is none. */
function readTextParam(value: string | string[] | undefined): string | undefined {
  const text = (Array.isArray(value) ? value[0] : value)?.trim()
  return text ? text.slice(0, 200) : undefined
}

export default async function ExpensesPage({ searchParams }: ExpensesPageProps): Promise<React.JSX.Element> {
  const [canView, canManage] = await Promise.all([
    checkUserPermission('expenses', 'view'),
    checkUserPermission('expenses', 'manage'),
  ])
  if (!canView) {
    redirect('/unauthorized')
  }

  // The insights chart links here with ?from=&to= for one period, and the list keeps its filters in
  // the address (from, to, company). They are applied here, so the first render is already the
  // filtered list and the browser does not load it a second time.
  const params = await searchParams
  const initialFilters: ExpenseFilters = {
    dateFrom: readDateParam(params.from),
    dateTo: readDateParam(params.to),
  }
  const companySearch = readTextParam(params.company)
  if (companySearch) initialFilters.companySearch = companySearch

  let loadError: string | null = null

  const [expensesResult, statsResult] = await Promise.all([
    getExpenses(initialFilters),
    getExpenseStats(),
  ])

  if (!expensesResult.success) {
    loadError = expensesResult.error ?? 'Failed to load expenses'
  }
  if (!statsResult.success) {
    loadError = loadError ?? statsResult.error ?? 'Failed to load expense stats'
  }

  if (loadError) {
    return (
      <PageLayout {...EXPENSES_LIST_LAYOUT}>
        <Alert tone="danger" title="Failed to load expenses">
          {loadError}
        </Alert>
      </PageLayout>
    )
  }

  // ExpensesClient renders the PageLayout, so the New Expense header action can open its form.
  // No key from the filters: the client keeps its own filter state and writes it to the address
  // bar with replaceState, so a save's revalidation re-renders with the new filters in the URL.
  // Keying on them would remount the client then, throwing away an open form mid-upload.
  return (
    <ExpensesClient
      initialExpenses={expensesResult.data ?? []}
      initialFilters={initialFilters}
      canManage={canManage}
      initialStats={statsResult.data ?? { quarterTotal: 0, vatReclaimable: 0, missingReceipts: 0, supplierSpend: [] }}
    />
  )
}
