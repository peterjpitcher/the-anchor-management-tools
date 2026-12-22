import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getLineItemCatalog } from '@/app/actions/invoices'
import CatalogClient from './CatalogClient'

export const dynamic = 'force-dynamic'

export default async function LineItemCatalogPage() {
  if (!(await checkUserPermission('invoices', 'view'))) {
    redirect('/unauthorized')
  }

  const [result, canManage, canExport] = await Promise.all([
    getLineItemCatalog(),
    checkUserPermission('invoices', 'manage'),
    checkUserPermission('invoices', 'export'),
  ])

  return (
    <CatalogClient
      initialItems={result.items ?? []}
      initialLoadError={result.error || (!result.items ? 'Failed to load catalog items' : null)}
      permissions={{ canManage, canExport }}
    />
  )
}
