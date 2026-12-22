import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getRecurringInvoice } from '@/app/actions/recurring-invoices'
import { getLineItemCatalog } from '@/app/actions/invoices'
import { getVendors } from '@/app/actions/vendors'
import { PageLayout } from '@/ds'
import EditRecurringInvoiceClient from './EditRecurringInvoiceClient'

export const dynamic = 'force-dynamic'

interface Props {
  params: Promise<{ id: string }>
}

export default async function EditRecurringInvoicePage({ params }: Props) {
  const { id } = await params

  if (!(await checkUserPermission('invoices', 'edit'))) {
    redirect('/unauthorized')
  }

  const [recurringResult, vendorsResult, catalogResult] = await Promise.all([
    getRecurringInvoice(id),
    getVendors(),
    getLineItemCatalog(),
  ])

  const layoutProps = {
    title: 'Edit Recurring Invoice',
    subtitle: 'Update recurring invoice template',
    backButton: { label: 'Back to Recurring Invoice', href: `/invoices/recurring/${id}` },
  }

  const recurringInvoice = recurringResult.recurringInvoice
  if (recurringResult.error || !recurringInvoice) {
    return <PageLayout {...layoutProps} error={recurringResult.error || 'Recurring invoice not found'} />
  }

  const loadError = vendorsResult.error || catalogResult.error
  if (loadError) {
    return <PageLayout {...layoutProps} error={loadError} />
  }

  return (
    <EditRecurringInvoiceClient
      recurringInvoice={recurringInvoice}
      vendors={vendorsResult.vendors ?? []}
      catalogItems={catalogResult.items ?? []}
    />
  )
}
