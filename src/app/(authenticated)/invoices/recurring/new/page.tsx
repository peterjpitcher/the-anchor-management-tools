import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getLineItemCatalog } from '@/app/actions/invoices'
import { getVendors } from '@/app/actions/vendors'
import NewRecurringInvoiceClient from './NewRecurringInvoiceClient'

export const dynamic = 'force-dynamic'

export default async function NewRecurringInvoicePage() {
  if (!(await checkUserPermission('invoices', 'create'))) {
    redirect('/unauthorized')
  }

  const [vendorsResult, catalogResult] = await Promise.all([getVendors(), getLineItemCatalog()])

  return (
    <NewRecurringInvoiceClient
      vendors={vendorsResult.vendors ?? []}
      catalogItems={catalogResult.items ?? []}
      loadError={vendorsResult.error || catalogResult.error || null}
    />
  )
}
