import { redirect } from 'next/navigation'
import PrivateBookingsClient from './_components/PrivateBookingsClient'
import {
  fetchPrivateBookings,
  type PrivateBookingDashboardItem
} from '@/app/actions/private-bookings-dashboard'
import { getCurrentUserModuleActions } from '@/app/actions/rbac'
import { parseListFilters } from './_shared/list-filters'

interface PrivateBookingsPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

export default async function PrivateBookingsPage({ searchParams }: PrivateBookingsPageProps) {
  // The filters live in the address, so Back from a booking returns to the same view.
  const filters = parseListFilters(searchParams ? await searchParams : {})

  const permissionsResult = await getCurrentUserModuleActions('private_bookings')

  if ('error' in permissionsResult) {
    if (permissionsResult.error === 'Not authenticated') {
      redirect('/login')
    }
    redirect('/unauthorized')
  }

  const actions = new Set(permissionsResult.actions)
  const canView = actions.has('view') || actions.has('manage')
  const canCreate = actions.has('create') || actions.has('manage')
  const canEdit = actions.has('edit') || actions.has('manage')
  const canDelete = actions.has('delete')

  if (!canView) {
    redirect('/unauthorized')
  }

  const permissions = {
    hasCreatePermission: canCreate,
    hasEditPermission: canEdit,
    hasDeletePermission: canDelete
  }

  let initialBookings: PrivateBookingDashboardItem[] = []
  let initialTotalCount = 0
  let initialAttentionCount: number | null = null
  let initialError: string | null = null

  const initialResult = await fetchPrivateBookings({
    status: filters.status,
    dateFilter: filters.dateFilter,
    includeCancelled: filters.includeCancelled,
    search: filters.search,
    needsAttention: filters.needsAttention,
    page: filters.page,
    pageSize: 20,
  })

  if (!initialResult || 'error' in initialResult) {
    const errorMessage = initialResult?.error ?? 'Failed to load private bookings.'
    if (errorMessage === 'Authentication required') {
      redirect('/login')
    }
    initialError = errorMessage
  } else {
    initialBookings = initialResult.data
    initialTotalCount = initialResult.totalCount
    initialAttentionCount = initialResult.attentionCount
  }

  return (
    <PrivateBookingsClient
      permissions={permissions}
      initialBookings={initialBookings}
      initialTotalCount={initialTotalCount}
      initialAttentionCount={initialAttentionCount}
      initialFilters={filters}
      pageSize={20}
      initialError={initialError}
    />
  )
}
