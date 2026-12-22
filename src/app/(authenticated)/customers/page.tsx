import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getCustomerList } from '@/app/actions/customers'
import CustomersClient from './_components/CustomersClient'
import { parseCustomersListParams, type CustomersListSearchParams } from './_shared/list-url'

interface Props {
  searchParams: Promise<CustomersListSearchParams>
}

/**
 * The URL is the list's state: page, search, SMS filter and page size all come from it, and the
 * client changes them with router.replace, so a refresh, a shared link or Back from a customer
 * shows the same list.
 */
export default async function CustomersPage({ searchParams }: Props) {
  const resolved = await searchParams

  // The checks are independent, so they run together rather than one after another.
  const [canView, canManage, canDelete, canSendBulkMessages] = await Promise.all([
    checkUserPermission('customers', 'view'),
    checkUserPermission('customers', 'manage'),
    checkUserPermission('customers', 'delete'),
    checkUserPermission('messages', 'send_marketing'),
  ])
  if (!canView) {
    redirect('/unauthorized')
  }

  // Page and size are clamped here as well as in the action: a hand-edited ?size=100000 must not
  // reach the database.
  const listState = parseCustomersListParams(resolved)

  const data = await getCustomerList({
    page: listState.page,
    pageSize: listState.pageSize,
    searchTerm: listState.search,
    smsFilter: listState.smsFilter,
  })

  return (
    <CustomersClient
      data={data}
      listState={listState}
      canManageCustomers={canManage}
      canDeleteCustomers={canDelete}
      canSendBulkMessages={canSendBulkMessages}
    />
  )
}
