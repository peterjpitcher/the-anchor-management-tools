import type { HeaderNavItem } from '@/ds'

/**
 * The Receipts tab row. Pure module, safe to import from server and client components.
 *
 * Five tabs: Transactions, Rules, Vendors, Reports and Bulk classify. Reports covers three pages
 * (Monthly, Bank balance, Business health), so those three share one active tab and the path alone
 * cannot say which tab is current. Every page therefore passes the view it shows, and receiptsNav()
 * marks exactly one tab active. "Needs vendor" and "Needs expense" are filters on Transactions
 * (`?needsVendor=1`, `?needsExpense=1`), not tabs.
 */

export type ReceiptsView = 'workspace' | 'rules' | 'vendors' | 'bulk' | ReportsView

/** The three pages behind the Reports tab. */
export type ReportsView = 'monthly' | 'bank-balance' | 'pnl'

export type ReceiptsNavState = { view: ReceiptsView }

type ReceiptsTabId = 'workspace' | 'rules' | 'vendors' | 'reports' | 'bulk'

/** Where each tab points. Reports opens on Monthly. */
const RECEIPTS_TAB_HREF: Record<ReceiptsTabId, string> = {
  workspace: '/receipts',
  rules: '/receipts/rules',
  vendors: '/receipts/vendors',
  reports: '/receipts/monthly',
  bulk: '/receipts/bulk',
}

export const RECEIPTS_NAV: HeaderNavItem[] = [
  { label: 'Transactions', href: RECEIPTS_TAB_HREF.workspace },
  { label: 'Rules', href: RECEIPTS_TAB_HREF.rules },
  { label: 'Vendors', href: RECEIPTS_TAB_HREF.vendors },
  { label: 'Reports', href: RECEIPTS_TAB_HREF.reports },
  { label: 'Bulk classify', href: RECEIPTS_TAB_HREF.bulk },
]

/** The pages behind the Reports tab, in switch order. */
export const RECEIPTS_REPORTS: ReadonlyArray<{ view: ReportsView; label: string; href: string }> = [
  { view: 'monthly', label: 'Monthly', href: '/receipts/monthly' },
  { view: 'bank-balance', label: 'Bank balance', href: '/receipts/bank-balance' },
  { view: 'pnl', label: 'Business health', href: '/receipts/pnl' },
]

export function isReportsView(view: ReceiptsView): view is ReportsView {
  return RECEIPTS_REPORTS.some((report) => report.view === view)
}

function receiptsActiveTab(state: ReceiptsNavState): ReceiptsTabId {
  return isReportsView(state.view) ? 'reports' : state.view
}

/**
 * RECEIPTS_NAV for one page, with its tab marked active. Bulk classification redirects without
 * `receipts:manage`, so a view-only user is never shown that tab.
 */
export function receiptsNav(state: ReceiptsNavState, { canManage = true }: { canManage?: boolean } = {}): HeaderNavItem[] {
  const activeHref = RECEIPTS_TAB_HREF[receiptsActiveTab(state)]
  return RECEIPTS_NAV
    .filter((item) => canManage || item.href !== RECEIPTS_TAB_HREF.bulk)
    .map((item) => ({ ...item, active: item.href === activeHref }))
}
