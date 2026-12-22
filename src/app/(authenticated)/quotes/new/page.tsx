import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getVendors } from '@/app/actions/vendors'
import { getLineItemCatalog } from '@/app/actions/invoices'
import { BACK_TO_QUOTES } from '@/app/(authenticated)/invoices/_shared/nav'
import QuoteForm from '../_components/QuoteForm'

export const dynamic = 'force-dynamic'

/** New Quote: permission and the vendor and catalogue lists are settled on the server. */
export default async function NewQuotePage(): Promise<React.JSX.Element> {
  const canCreate = await checkUserPermission('invoices', 'create')
  if (!canCreate) {
    redirect('/unauthorized')
  }

  const [vendorResult, catalogResult] = await Promise.all([getVendors(), getLineItemCatalog()])
  const loadError = vendorResult.error
    ? vendorResult.error
    : catalogResult.error
      ? catalogResult.error
      : null

  return (
    <QuoteForm
      title="New Quote"
      subtitle="Create a new quote"
      backButton={BACK_TO_QUOTES}
      vendors={vendorResult.vendors ?? []}
      catalogItems={catalogResult.items ?? []}
      loadError={loadError}
    />
  )
}
