import { redirect } from 'next/navigation'
import { hasPrivateBookingPermission } from '@/lib/private-bookings/permissions'
import CalendarView from '@/components/private-bookings/CalendarView'
import { PageLayout } from '@/ds'
import { checkUserPermission, getCurrentUserModuleActions } from '@/app/actions/rbac'
import { fetchPrivateBookingsForCalendar } from '@/app/actions/private-bookings-dashboard'
import { privateBookingsNav, canOpenPrivateBookingSettings } from '../_shared/nav'

export default async function PrivateBookingsCalendarPage() {
  const [permissionsResult, canViewReports] = await Promise.all([
    getCurrentUserModuleActions('private_bookings'),
    checkUserPermission('reports', 'view'),
  ])

  if ('error' in permissionsResult) {
    if (permissionsResult.error === 'Not authenticated') {
      redirect('/login')
    }
    redirect('/unauthorized')
  }

  const actions = new Set(permissionsResult.actions)
  const canView = hasPrivateBookingPermission(actions, 'view')

  if (!canView) {
    redirect('/unauthorized')
  }

  const canViewSmsQueue = actions.has('view_sms_queue') || actions.has('manage')
  const layoutProps = {
    title: 'Private Bookings',
    subtitle: 'Calendar: every booking, month by month',
    navItems: privateBookingsNav({ canViewSmsQueue, canViewReports, canOpenSettings: canOpenPrivateBookingSettings(actions) }),
  }

  const result = await fetchPrivateBookingsForCalendar()

  if ('error' in result) {
    return <PageLayout {...layoutProps} error={result.error} />
  }

  // CalendarView renders the PageLayout, so its Calendar/Agenda switch can sit in the header.
  return <CalendarView bookings={result.data} layoutProps={layoutProps} />
}
