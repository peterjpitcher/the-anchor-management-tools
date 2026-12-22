import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getRecurringInvoices } from '@/app/actions/recurring-invoices'
import RecurringInvoicesClient from './RecurringInvoicesClient'

export const dynamic = 'force-dynamic'

export default async function RecurringInvoicesPage() {
  if (!(await checkUserPermission('invoices', 'view'))) {
    redirect('/unauthorized')
  }

  const [result, canCreate, canEdit, canDelete, canExport] = await Promise.all([
    getRecurringInvoices(),
    checkUserPermission('invoices', 'create'),
    checkUserPermission('invoices', 'edit'),
    checkUserPermission('invoices', 'delete'),
    checkUserPermission('invoices', 'export'),
  ])

  return (
    <RecurringInvoicesClient
      initialRecurringInvoices={result.recurringInvoices ?? []}
      initialLoadError={result.recurringInvoices ? null : result.error || 'Failed to load recurring invoices'}
      permissions={{ canCreate, canEdit, canDelete, canExport }}
    />
  )
}
