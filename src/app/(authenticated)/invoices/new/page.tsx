import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getLineItemCatalog } from '@/app/actions/invoices'
import { getVendors } from '@/app/actions/vendors'
import NewInvoiceClient from './NewInvoiceClient'

export const dynamic = 'force-dynamic'

export default async function NewInvoicePage() {
  if (!(await checkUserPermission('invoices', 'create'))) {
    redirect('/unauthorized')
  }

  const [vendorsResult, catalogResult] = await Promise.all([getVendors(), getLineItemCatalog()])

  return (
    <NewInvoiceClient
      vendors={vendorsResult.vendors ?? []}
      catalogItems={catalogResult.items ?? []}
      loadError={vendorsResult.error || catalogResult.error || null}
    />
  )
}
