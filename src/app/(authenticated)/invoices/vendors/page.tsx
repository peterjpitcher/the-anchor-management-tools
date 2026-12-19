import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getVendors } from '@/app/actions/vendors'
import { getVendorPrimaryContacts } from '@/app/actions/vendor-contacts'
import VendorsClient from './VendorsClient'

export const dynamic = 'force-dynamic'

export default async function VendorsPage() {
  const canView = await checkUserPermission('invoices', 'view')
  if (!canView) {
    redirect('/unauthorized')
  }

  const [vendorsResult, contactsResult, canCreate, canEdit, canDelete, canExport] = await Promise.all([
    getVendors(),
    getVendorPrimaryContacts(),
    checkUserPermission('invoices', 'create'),
    checkUserPermission('invoices', 'edit'),
    checkUserPermission('invoices', 'delete'),
    checkUserPermission('invoices', 'export'),
  ])

  return (
    <VendorsClient
      initialVendors={vendorsResult.vendors ?? []}
      initialPrimaryContacts={contactsResult.contacts ?? {}}
      initialLoadError={vendorsResult.error || (!vendorsResult.vendors ? 'Failed to load vendors' : null)}
      permissions={{ canCreate, canEdit, canDelete, canExport }}
    />
  )
}
