import { redirect } from 'next/navigation'
import { getCurrentUserModuleActions } from '@/app/actions/rbac'
import { hasPrivateBookingPermission } from '@/lib/private-bookings/permissions'
import { NewPrivateBookingForm } from './NewPrivateBookingForm'

export const dynamic = 'force-dynamic'

/**
 * New private booking. The create permission is checked here, before the form is sent, rather
 * than after it has loaded in the browser. createPrivateBooking checks it again on save.
 */
export default async function NewPrivateBookingPage() {
  const permissions = await getCurrentUserModuleActions('private_bookings')
  if ('error' in permissions) {
    if (permissions.error === 'Not authenticated') {
      redirect('/login')
    }
    console.error('Unable to verify private bookings permissions', permissions.error)
    redirect('/private-bookings')
  }
  if (!hasPrivateBookingPermission(new Set(permissions.actions), 'create')) {
    redirect('/private-bookings')
  }

  return <NewPrivateBookingForm />
}
