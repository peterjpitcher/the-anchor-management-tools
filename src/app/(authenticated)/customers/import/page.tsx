import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import ImportCustomersClient from '../_components/ImportCustomersClient'

export default async function ImportCustomersPage() {
  const canManage = await checkUserPermission('customers', 'manage')
  if (!canManage) {
    redirect('/unauthorized')
  }

  return <ImportCustomersClient />
}
