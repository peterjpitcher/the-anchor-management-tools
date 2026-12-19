import { redirect } from 'next/navigation'
import PrivateBookingsClient from './_components/PrivateBookingsClient'
import {
  fetchPrivateBookings,
  type PrivateBookingDashboardItem
} from '@/app/actions/private-bookings-dashboard'
import { getCurrentUserModuleActions } from '@/app/actions/rbac'
import { hasPrivateBookingPermission } from '@/lib/private-bookings/permissions'
import { listQueryOptions, parseListFilters } from './_shared/list-filters'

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

  // One rule for every private hire page: manage implies the standard actions.
  const actions = new Set(permissionsResult.actions)
  const canView = hasPrivateBookingPermission(actions, 'view')
  const canCreate = hasPrivateBookingPermission(actions, 'create')
  const canEdit = hasPrivateBookingPermission(actions, 'edit')
  const canDelete = hasPrivateBookingPermission(actions, 'delete')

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
    ...listQueryOptions(filters),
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
