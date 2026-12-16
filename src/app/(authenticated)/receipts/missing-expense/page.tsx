import { redirect } from 'next/navigation'

/**
 * Expense Gaps is retired: it is the "Needs expense" filter on the Transactions tab. The old
 * address keeps working for bookmarks. Permissions are checked by the page it redirects to, which
 * sends anyone without `receipts:view` to /unauthorized.
 */
export default function ReceiptsMissingExpensePage(): never {
  redirect('/receipts?needsExpense=1&outstanding=0')
}
