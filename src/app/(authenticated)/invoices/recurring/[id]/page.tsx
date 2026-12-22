import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getRecurringInvoice } from '@/app/actions/recurring-invoices'
import { PageLayout } from '@/ds'
import { BACK_TO_RECURRING } from '../../_shared/nav'
import RecurringInvoiceDetailClient from './RecurringInvoiceDetailClient'

export const dynamic = 'force-dynamic'

interface Props {
  params: Promise<{ id: string }>
}

export default async function RecurringInvoiceDetailPage({ params }: Props) {
  const { id } = await params

  if (!(await checkUserPermission('invoices', 'view'))) {
    redirect('/unauthorized')
  }

  const [result, canCreate, canEdit, canDelete] = await Promise.all([
    getRecurringInvoice(id),
    checkUserPermission('invoices', 'create'),
    checkUserPermission('invoices', 'edit'),
    checkUserPermission('invoices', 'delete'),
  ])

  if (result.error || !result.recurringInvoice) {
    return (
      <PageLayout
        title="Recurring Invoice"
        subtitle="View recurring invoice template"
        backButton={BACK_TO_RECURRING}
        error={result.error || 'Recurring invoice not found'}
      />
    )
  }

  return (
    <RecurringInvoiceDetailClient
      initialRecurringInvoice={result.recurringInvoice}
      permissions={{ canCreate, canEdit, canDelete }}
    />
  )
}
