import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import NewCustomerClient from '../_components/NewCustomerClient'

export default async function NewCustomerPage() {
  const canManage = await checkUserPermission('customers', 'manage')
  if (!canManage) {
    redirect('/unauthorized')
  }

  return <NewCustomerClient />
}
