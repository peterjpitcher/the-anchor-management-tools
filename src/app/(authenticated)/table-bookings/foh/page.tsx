import { redirect } from 'next/navigation'
import { PageLayout } from '@/ds'
import { getPermissionStatus, getUserPermissions } from '@/app/actions/rbac'
import { PermissionService } from '@/services/permission'
import type { ActionType, ModuleName } from '@/types/rbac'
import { PermissionsUnavailable } from '@/components/features/shared/PermissionsUnavailable'
import { resolveTradingDayNow } from '@/lib/business-hours/trading-day'
import { FohScheduleClient } from './FohScheduleClient'
import { isFohOnlyUser } from '@/lib/foh/user-mode'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getOpenSessions } from '@/app/actions/timeclock'
import Image from 'next/image'
import FohClockWidget from './FohClockWidget'
import { ChecklistMidShiftPrompt } from '@/app/(authenticated)/checklists/_components/ChecklistMidShiftPrompt'
import { getDeploymentVersion } from '@/lib/foh/deployment-version'
import { onClockScreen } from '@/lib/employees/current-staff'

const MANAGER_IPAD_EMAIL = 'manager@the-anchor.pub'

export default async function TableBookingsFohPage() {
  const supabase = await createClient()

  // Everything the page needs, in one round: the checks, the super-admin and manage lookups for the
  // signed-in user, the manager iPad's clock widget data and the trading day. The user-dependent
  // reads chain off the one auth lookup rather than waiting for the whole first batch. Nothing here
  // is rendered before the view check below has passed.
  const authPromise = supabase.auth.getUser()
  type ClockEmployee = {
    employee_id: string
    first_name: string | null
    last_name: string | null
    preferred_name: string | null
  }
  type ClockSession = import('@/app/actions/timeclock').OpenSessionSummary & { employee_name: string }

  // One permission list and one super-admin answer, both from the shared 60-second cache (as the
  // BOH page reads them), instead of four separate checks that each read both. The view check keeps
  // its own status call so a failed lookup shows the retry screen, never Access Denied (BK-095).
  const [
    authResult,
    viewStatus,
    permissionsResult,
    isSuperAdmin,
    clockWidget,
    tradingDay,
  ] = await Promise.all([
    authPromise,
    getPermissionStatus('table_bookings', 'view'),
    getUserPermissions(),
    authPromise
      .then((result) => (result.data.user ? PermissionService.getRoleNames(result.data.user.id) : []))
      .then((roleNames) => roleNames.includes('super_admin'))
      .catch(() => false),
    // Clock widget data, for the manager kiosk only.
    authPromise.then(async (result): Promise<{ employees: ClockEmployee[]; sessions: ClockSession[] }> => {
      if (result.data.user?.email?.toLowerCase() !== MANAGER_IPAD_EMAIL) {
        return { employees: [], sessions: [] }
      }
      const admin = createAdminClient()
      const [{ data: emps }, sessionsResult] = await Promise.all([
        admin.from('employees').select('employee_id, first_name, last_name, preferred_name, status, employment_end_date').in('status', ['Active', 'Started Separation']).order('first_name').order('last_name'),
        getOpenSessions(),
      ])
      const sessions = sessionsResult.success ? (sessionsResult.data as ClockSession[]) : []
      // As on the kiosk: someone past their last working day is listed only while still clocked in.
      const employees = onClockScreen(
        (emps ?? []) as Array<ClockEmployee & { status: string; employment_end_date: string | null }>,
        new Set(sessions.map((session) => session.employee_id)),
      ).map(({ employee_id, first_name, last_name, preferred_name }) => ({ employee_id, first_name, last_name, preferred_name }))
      return { employees, sessions }
    }),
    // The service the floor is working: the night before, from midnight until an after-midnight
    // close (1am on New Year's Eve), otherwise today.
    resolveTradingDayNow(createAdminClient()),
  ])

  // A failed lookup is a connection problem, not a refusal: show a retry screen, never Access
  // Denied (BK-095). A real refusal still redirects.
  if (viewStatus === 'unavailable') {
    return <PermissionsUnavailable />
  }
  if (viewStatus !== 'allowed') {
    redirect('/unauthorized')
  }

  const permissions = permissionsResult.success && permissionsResult.data
    ? permissionsResult.data
    : []
  // A super admin holds everything; otherwise the permission must be in the list; a failed read
  // answers no, as checkUserPermission did.
  const has = (moduleName: ModuleName, action: ActionType): boolean =>
    isSuperAdmin || permissions.some((p) => p.module_name === moduleName && p.action === action)
  const canEdit = has('table_bookings', 'edit')
  const canViewReports = has('reports', 'view')
  const canManageSettings = has('settings', 'manage')
  // Waiving a deposit, or marking a pub event, needs table_bookings manage (D18, BK-106), which the
  // Deputy role holds too; a role-name check refused it.
  const canWaiveDeposit = Boolean(authResult.data.user?.id) && has('table_bookings', 'manage')
  const fohOnlyMode = isFohOnlyUser(permissions)
  const navItems = fohOnlyMode
    ? undefined
    : [
        { label: 'Back of House', href: '/table-bookings/boh' },
        { label: 'Front of House', href: '/table-bookings/foh' },
        ...(canViewReports ? [{ label: 'Reports', href: '/table-bookings/reports' }] : [])
      ]
  // No "Back to Dashboard" here. This is the floor screen and the people using it
  // work the floor, so the dashboard is a dead end for them. The nav items above
  // are the only exits this screen offers.
  const useManagerKioskStyle = authResult.data.user?.email?.toLowerCase() === MANAGER_IPAD_EMAIL
  const contentClassName = useManagerKioskStyle ? '!px-2 sm:!px-3 lg:!px-4 !pt-1' : undefined

  const clockWidgetEmployees = clockWidget.employees
  const clockWidgetSessions = clockWidget.sessions
  const initialDate = tradingDay.date

  const headerActions = useManagerKioskStyle
    ? (
        <div className="flex items-center gap-2">
          <FohClockWidget employees={clockWidgetEmployees} initialSessions={clockWidgetSessions} />
          <Image
            src="/logo.png"
            alt="The Anchor logo"
            width={320}
            height={110}
            className="h-8 w-auto md:h-10"
            priority
          />
        </div>
      )
    // Table Setup is in the toolbar's More menu, so the title band can go entirely.
    : undefined

  return (
    <PageLayout
      title="Front of House Schedule"
      // The tabs already say where you are; the title stays for screen readers only, so the
      // tables start higher up the screen (owner review, 22 November 2026).
      hideTitle
      navItems={navItems}
      headerVariant={useManagerKioskStyle ? 'dark' : 'default'}
      contentClassName={contentClassName}
      headerActions={headerActions}
      showHeaderActionsOnMobile={useManagerKioskStyle}
      hideMobileMenuButton
      compactHeader={useManagerKioskStyle}
      padded={!useManagerKioskStyle}
    >
      {/* The 'still open from earlier' strip (BK-130) now sits inside the client, so it refreshes
          with the schedule instead of loading once and going stale. */}
      <FohScheduleClient
        initialDate={initialDate}
        deploymentVersion={getDeploymentVersion()}
        canEdit={canEdit}
        isSuperAdmin={isSuperAdmin}
        canWaiveDeposit={canWaiveDeposit}
        canManageSettings={canManageSettings && !useManagerKioskStyle}
        styleVariant={useManagerKioskStyle ? 'manager_kiosk' : 'default'}
      />
      {/* Renders nothing unless the module + prompts flags are on and a during-service
          check is due (spec 9.2). Dark by default. */}
      <ChecklistMidShiftPrompt />
    </PageLayout>
  )
}
