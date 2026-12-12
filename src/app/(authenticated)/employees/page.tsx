import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getEmployeesRoster } from '@/app/actions/employeeQueries'
import { getRightToWorkEnforceSwitch } from '@/app/actions/right-to-work-settings'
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

  const initialData = await getEmployeesRoster({
    statusFilter,
    searchTerm,
    page,
    pageSize: 50
  })

  // The right to work switch is for people who can manage employees only.
  const enforceSwitch = canManage ? await getRightToWorkEnforceSwitch() : null

  return (
    <EmployeesClient
      initialData={initialData}
      initialError={initialData.error ?? null}
      permissions={{
        canCreate,
        canExport,
        canEdit,
      }}
      footerSlot={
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
