'use client'

import { useEffect, useMemo, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import EmployeeForm from '@/components/features/employees/EmployeeForm'
import FinancialDetailsForm from '@/components/features/employees/FinancialDetailsForm'
import HealthRecordsForm from '@/components/features/employees/HealthRecordsForm'
import { updateEmployee } from '@/app/actions/employeeActions'
import type { Employee, EmployeeFinancialDetails, EmployeeHealthRecord } from '@/types/database'
import { PageLayout, Tabs } from '@/ds'
import { employeePageTitle } from '../../_shared/employee-title'

interface EmployeeEditClientProps {
  employee: Employee
  financialDetails: EmployeeFinancialDetails | null
  healthRecord: EmployeeHealthRecord | null
}

/**
 * Edit Employee: personal, financial and health details. Right to work is not here: the profile's
 * Right to Work tab edits it in place, and a second copy here was a second way to do the same job.
 * Each form's Cancel and save return to the matching tab of the profile.
 */

export default function EmployeeEditClient({
  employee,
  financialDetails,
  healthRecord,
}: EmployeeEditClientProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const requestedTab = searchParams.get('tab')
  const tabKeys = useMemo(() => ['personal', 'financial', 'health'], [])
  const [activeTab, setActiveTab] = useState(tabKeys.includes(requestedTab ?? '') ? requestedTab! : 'personal')

  useEffect(() => {
    if (requestedTab && tabKeys.includes(requestedTab)) {
      setActiveTab(requestedTab)
    }
  }, [requestedTab, tabKeys])

  const handleTabChange = (tab: string) => {
    setActiveTab(tab)
    router.replace(`/employees/${employee.employee_id}/edit?tab=${tab}`, { scroll: false })
  }

  // Every form ends with its own Cancel, back to the employee.
  const employeeHref = `/employees/${employee.employee_id}`

  const tabs = [
    {
      id: 'personal',
      label: 'Personal Details',
      content: (
        <EmployeeForm
          employee={employee}
          formAction={updateEmployee}
          initialFormState={null}
          cancelHref={`${employeeHref}?tab=details`}
        />
      )
    },
    {
      id: 'financial',
      label: 'Financial Details',
      content: (
        <FinancialDetailsForm
          employeeId={employee.employee_id}
          financialDetails={financialDetails}
          cancelHref={`${employeeHref}?tab=financial`}
        />
      )
    },
    {
      id: 'health',
      label: 'Health Records',
      content: (
        <HealthRecordsForm
          employeeId={employee.employee_id}
          healthRecord={healthRecord}
          cancelHref={`${employeeHref}?tab=health`}
        />
      )
    }
  ]

  return (
    <PageLayout
      title="Edit Employee"
      // The employee's name, as their page is titled.
      subtitle={employeePageTitle(employee)}
      // Back to the employee's page, named as that page is titled.
      backButton={{ label: `Back to ${employeePageTitle(employee)}`, href: employeeHref }}
      containerSize="md"
    >
      <Tabs aria-label="Employee details" tabs={tabs} activeTab={activeTab} onTabChange={handleTabChange} />
    </PageLayout>
  )
}
