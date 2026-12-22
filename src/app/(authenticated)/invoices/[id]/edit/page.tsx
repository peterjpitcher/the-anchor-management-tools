import { notFound, redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getInvoice, getLineItemCatalog } from '@/app/actions/invoices'
import { getVendors } from '@/app/actions/vendors'
import { PageLayout } from '@/ds'
import { invoicePageTitle } from '../../_shared/nav'
import EditInvoiceClient from './EditInvoiceClient'

export const dynamic = 'force-dynamic'

interface Props {
  params: Promise<{ id: string }>
}

export default async function EditInvoicePage({ params }: Props) {
  const { id } = await params

  if (!(await checkUserPermission('invoices', 'edit'))) {
    redirect('/unauthorized')
  }

  const [invoiceResult, vendorsResult, catalogResult] = await Promise.all([
    getInvoice(id),
    getVendors(),
    getLineItemCatalog(),
  ])

  const invoice = invoiceResult.invoice
  const layoutProps = {
    title: 'Edit Invoice',
    subtitle: 'Update invoice details',
    backButton: { label: `Back to ${invoicePageTitle(invoice?.invoice_number)}`, href: `/invoices/${id}` },
  }

  if (invoiceResult.error) {
    return <PageLayout {...layoutProps} error={invoiceResult.error} />
  }
  if (!invoice) {
    notFound()
  }
  if (invoice.status !== 'draft') {
    return <PageLayout {...layoutProps} error="Only draft invoices can be edited" />
  }
  const loadError = vendorsResult.error || catalogResult.error
  if (loadError) {
    return <PageLayout {...layoutProps} error={loadError} />
  }

  return (
    <EditInvoiceClient
      invoice={invoice}
      vendors={vendorsResult.vendors ?? []}
      catalogItems={catalogResult.items ?? []}
    />
  )
}
