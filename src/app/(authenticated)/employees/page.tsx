import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getEmployeesRoster } from '@/app/actions/employeeQueries'
import { getRightToWorkEnforceSwitch } from '@/app/actions/right-to-work-settings'
import { getPendingOnboardingInvites } from '@/app/actions/employeeInvite'
import { RightToWorkEnforceSwitch } from '@/components/features/employees/RightToWorkEnforceSwitch'
import EmployeesClient from './_components/EmployeesClient'

export const dynamic = 'force-dynamic'

interface PageProps {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}

type EmployeeStatus = 'all' | 'Active' | 'Former' | 'Onboarding' | 'Started Separation'

export default async function EmployeesPage({ searchParams }: PageProps) {
  const [canView, canCreate, canExport, canEdit, canManage] = await Promise.all([
    checkUserPermission('employees', 'view'),
    checkUserPermission('employees', 'create'),
    checkUserPermission('employees', 'export'),
    checkUserPermission('employees', 'edit'),
    checkUserPermission('employees', 'manage'),
  ])

  if (!canView) {
    redirect('/unauthorized')
  }

  const resolvedParams = await searchParams

  const page = Number(resolvedParams.page) || 1
  const searchTerm = typeof resolvedParams.search === 'string' ? resolvedParams.search : ''
  const statusParam = typeof resolvedParams.status === 'string' ? resolvedParams.status : 'Active'

  let statusFilter: EmployeeStatus = 'Active'
  if (['all', 'Active', 'Former', 'Onboarding', 'Started Separation'].includes(statusParam)) {
    statusFilter = statusParam as EmployeeStatus
  }

  // The right to work switch does not depend on the roster, so it starts loading straight away.
  // It is for people who can manage employees only.
  const enforceSwitchPromise = canManage ? getRightToWorkEnforceSwitch() : Promise.resolve(null)
  const initialData = await getEmployeesRoster({
    statusFilter,
    searchTerm,
    page,
    pageSize: 50
  })

  // Invite dates for the Onboarding rows on this page, so an expired link stands out.
  const onboardingIds = initialData.employees.filter((e) => e.status === 'Onboarding').map((e) => e.employee_id)
  const [invites, enforceSwitch] = await Promise.all([
    onboardingIds.length > 0 ? getPendingOnboardingInvites(onboardingIds) : Promise.resolve({ data: {} }),
    enforceSwitchPromise,
  ])

  return (
    <EmployeesClient
      initialData={initialData}
      initialError={initialData.error ?? null}
      permissions={{
        canCreate,
        canExport,
        canEdit,
      }}
      pendingInvites={invites.data}
      settingsSlot={
        enforceSwitch ? (
          <RightToWorkEnforceSwitch
            enabled={enforceSwitch.data?.enabled ?? null}
            loadError={enforceSwitch.error ?? null}
          />
        ) : null
      }
    />
  )
}
