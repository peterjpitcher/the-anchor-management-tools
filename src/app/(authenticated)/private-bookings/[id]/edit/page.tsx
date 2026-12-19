import { redirect } from 'next/navigation'
import { getCurrentUserModuleActions } from '@/app/actions/rbac'
import { hasPrivateBookingPermission } from '@/lib/private-bookings/permissions'
import { canViewPrivateBookingPricing, stripPrivateBookingMoney } from '@/lib/private-bookings/pricing-visibility'
import { PrivateBookingService } from '@/services/private-bookings'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'
import { EditPrivateBookingForm } from './EditPrivateBookingForm'

export const dynamic = 'force-dynamic'

interface PageProps {
  params: Promise<{ id: string }>
}

/**
 * Edit a private booking. Needs the edit permission (or manage), the same one
 * updatePrivateBooking checks on save; view alone used to open the form and fail on save.
 * The booking is read here, so the form arrives filled in.
 */
export default async function EditPrivateBookingPage({ params }: PageProps) {
  const { id } = await params

  const permissions = await getCurrentUserModuleActions('private_bookings')
  if ('error' in permissions) {
    if (permissions.error === 'Not authenticated') {
      redirect('/login')
    }
    console.error('Unable to verify private bookings permissions', permissions.error)
    return (
      <EditPrivateBookingForm
        bookingId={id}
        initialBooking={null}
        loadError="We could not verify your access to private bookings. Refresh the page to try again."
      />
    )
  }
  const actions = new Set(permissions.actions)
  if (!hasPrivateBookingPermission(actions, 'edit')) {
    redirect('/unauthorized')
  }
  // Staff without view_pricing get the form without the deposit and bar tab amounts: they are
  // neither sent to the browser nor posted back, and the save leaves them as they are.
  const canViewPricing = canViewPrivateBookingPricing(actions)

  let booking: PrivateBookingWithDetails | null = null
  let loadError: string | null = null
  try {
    const loaded = await PrivateBookingService.getBookingByIdForEdit(id)
    booking = canViewPricing ? loaded : stripPrivateBookingMoney(loaded)
  } catch (error) {
    if (error instanceof Error && error.message === 'Booking not found') {
      loadError = 'Booking not found'
    } else {
      console.error('Error fetching private booking for edit:', error)
      loadError = 'The booking could not be loaded. Refresh the page to try again.'
    }
  }

  // A completed booking is not edited here.
  if (booking?.status === 'completed') {
    redirect(`/private-bookings/${encodeURIComponent(id)}`)
  }

  return (
    <EditPrivateBookingForm
      bookingId={id}
      initialBooking={booking}
      loadError={loadError}
      canViewPricing={canViewPricing}
    />
  )
}
