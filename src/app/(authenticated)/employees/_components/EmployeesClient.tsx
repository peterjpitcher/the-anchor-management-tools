'use client'

import React, { useCallback, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { usePermissions } from '@/contexts/PermissionContext'
import { toast } from '@/ds'
import { exportEmployees } from '@/app/actions/employeeExport'
import { resendInvite, sendPortalInvite } from '@/app/actions/employeeInvite'
import type { EmployeeRosterResult } from '@/app/actions/employeeQueries'
import type { EmployeeRosterEmployee } from '@/services/employees'
import { formatDate } from '@/lib/dateUtils'
import { calculateLengthOfService } from '@/lib/employeeUtils'
import { displayName, displayNameWithLegal } from '@/lib/employees/display-name'
import InviteEmployeeModal from '@/components/features/employees/InviteEmployeeModal'
import { describeInviteStatus, isInviteExpired, type PendingInviteInfo } from '@/lib/employees/invite-status'
import { AddEmployeeDialog } from './AddEmployeeDialog'

import {
  PageLayout,
  Card,
  Stat,
  StatGrid,
  Badge,
  Button,
  Avatar,
  SearchInput,
  Segmented,
  Empty,
  Dropdown,
  DropdownItem,
  DataTable,
  TablePagination,
  Icon,
  type Column,
} from '@/ds'
import { EMPLOYEES_NAV } from '../_shared/nav'
import { employmentStatusLabel, employmentStatusTone } from '../_shared/status-ui'
import { RightToWorkExpiryBadge } from './RightToWorkExpiryBadge'

type EmployeeStatus = 'all' | 'Active' | 'Former' | 'Onboarding' | 'Started Separation'

interface EmployeesClientProps {
  initialData: EmployeeRosterResult
  initialError?: string | null
  permissions: { canCreate: boolean; canExport: boolean; canEdit: boolean }
  /** The latest unused onboarding invite for each Onboarding row on this page, by employee id. */
  pendingInvites?: Record<string, PendingInviteInfo>
  /** Optional settings card shown above the roster (the right to work switch, for people who can manage employees). */
  settingsSlot?: React.ReactNode
}

/** The DS "no value" marker, the same dash DescriptionList shows. */
const NO_VALUE = '—'

// Onboarding rows have no name on them yet, so the email address stays the fallback.
// A preferred name on its own is enough to name someone, even before the legal name
// has been filled in.
function hasNameToShow(employee: EmployeeRosterEmployee): boolean {
  return Boolean((employee.first_name && employee.last_name) || employee.preferred_name)
}

function employeeDisplayName(employee: EmployeeRosterEmployee): string {
  if (hasNameToShow(employee)) return displayName(employee, employee.email_address)
  return employee.email_address
}

// The list keeps the legal name alongside so people can still be found by the name on
// their paperwork.
function employeeListName(employee: EmployeeRosterEmployee): string {
  if (hasNameToShow(employee)) return displayNameWithLegal(employee, employee.email_address)
  return employee.email_address
}

function countOf(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

// A 'warning' means the invite may have gone (or went with a catch), so the button does not come
// back: pressing it again could send the person a second email.
function PortalInviteButton({ employeeId }: { employeeId: string }) {
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<'sent' | 'check' | null>(null)

  const handleClick = async (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation()
    if (pending || outcome) return
    setPending(true)
    const result = await sendPortalInvite(employeeId)
    setPending(false)
    if (result.type === 'success') { setOutcome('sent'); toast.success(result.message) }
    else if (result.type === 'warning') { setOutcome('check'); toast.warning(result.message, { duration: 10000 }) }
    else { toast.error(result.message) }
  }

  if (outcome === 'sent') return <span className="text-xs text-success-fg">Invite sent</span>
  if (outcome === 'check') return <span className="text-xs text-warning-fg">Check before resending</span>
  return (
    <Button type="button" variant="link" size="sm" onClick={handleClick} loading={pending}>
      Send Portal Invite
    </Button>
  )
}

// The same once-only rule as the portal invite: after a warning the button stays away.
function ResendInviteButton({ employeeId }: { employeeId: string }) {
  const router = useRouter()
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<'sent' | 'check' | null>(null)

  const handleClick = async (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation()
    if (pending || outcome) return
    setPending(true)
    const result = await resendInvite(employeeId)
    setPending(false)
    if (result.type === 'success') { setOutcome('sent'); toast.success(result.message); router.refresh() }
    else if (result.type === 'warning') { setOutcome('check'); toast.warning(result.message, { duration: 10000 }) }
    else { toast.error(result.message) }
  }

  if (outcome === 'sent') return <span className="text-xs text-success-fg">Invite sent</span>
  if (outcome === 'check') return <span className="text-xs text-warning-fg">Check before resending</span>
  return (
    <Button type="button" variant="link" size="sm" onClick={handleClick} loading={pending}>
      Resend Invite
    </Button>
  )
}

/** "Invite sent 3 Dec 2026, expires 10 Dec 2026": red once the link has run out. */
function InviteStatusLine({ invite }: { invite: PendingInviteInfo | undefined }) {
  if (!invite) return <p className="text-meta text-warning-fg">No invite link pending</p>
  return (
    <p className={isInviteExpired(invite) ? 'text-meta text-danger-fg' : 'text-meta text-text-soft'}>
      {describeInviteStatus(invite)}
    </p>
  )
}

export default function EmployeesClient({ initialData, initialError, permissions, pendingInvites = {}, settingsSlot }: EmployeesClientProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [isPending, startTransition] = useTransition()
  const [showInviteModal, setShowInviteModal] = useState(false)
  const [showAddDialog, setShowAddDialog] = useState(false)
  const { hasPermission } = usePermissions()
  const canManageSettings = hasPermission('settings', 'manage')

  const roster = initialData
  const selectedStatus = initialData.filters.statusFilter
  const searchTerm = initialData.filters.searchTerm
  const currentPage = initialData.pagination.page
  const pageSize = initialData.pagination.pageSize
  const currentEmployees = roster.employees

  const updateFilters = useCallback((updates: { status?: EmployeeStatus; search?: string; page?: number }) => {
    const params = new URLSearchParams(searchParams.toString())
    let hasChanges = false
    if (updates.status !== undefined && updates.status !== selectedStatus) {
      params.set('status', updates.status)
      if (updates.page === undefined) params.set('page', '1')
      hasChanges = true
    }
    if (updates.search !== undefined && updates.search !== searchTerm) {
      if (updates.search) params.set('search', updates.search); else params.delete('search')
      if (updates.page === undefined) params.set('page', '1')
      hasChanges = true
    }
    if (updates.page !== undefined && updates.page !== currentPage) {
      params.set('page', updates.page.toString()); hasChanges = true
    }
    if (hasChanges) startTransition(() => { router.push(`${pathname}?${params.toString()}`) })
  }, [searchParams, pathname, router, selectedStatus, searchTerm, currentPage])

  const handleExport = useCallback(async (format: 'csv' | 'json') => {
    if (!permissions.canExport) { toast.error('No permission to export.'); return }
    try {
      // The search box goes too, so the file holds the people the list is showing.
      const result = await exportEmployees({
        format,
        statusFilter: selectedStatus === 'all' ? undefined : selectedStatus,
        searchTerm: searchTerm || undefined,
      })
      if (result.error) { toast.error(result.error); return }
      if (!result.data || !result.filename) { toast.error('Export failed.'); return }
      const blob = new Blob([result.data], { type: format === 'csv' ? 'text/csv' : 'application/json' })
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a'); a.href = url; a.download = result.filename
      document.body.appendChild(a); a.click(); window.URL.revokeObjectURL(url); document.body.removeChild(a)
      // The number in the file, not the number on this page of the list.
      toast.success(`Exported ${countOf(result.count ?? 0, 'employee', 'employees')}`)
    } catch { toast.error('Failed to export.') }
  }, [permissions.canExport, searchTerm, selectedStatus])

  // Pay Bands and the two exports are the extras, in one labelled "More" menu beside Add employee.
  const hasMoreMenu = canManageSettings || permissions.canExport
  const headerActions = (
    <>
      {hasMoreMenu && (
        <Dropdown
          width="auto"
          trigger={
            <Button type="button" variant="secondary" size="sm" iconRight={<Icon name="chevronDown" size={14} />}>
              More
            </Button>
          }
        >
          {canManageSettings && (
            <DropdownItem icon={<Icon name="pound" size={16} />} onClick={() => router.push('/settings/pay-bands')}>
              Pay Bands
            </DropdownItem>
          )}
          {permissions.canExport && (
            <>
              <DropdownItem icon={<Icon name="download" size={16} />} onClick={() => handleExport('csv')}>
                Export CSV
              </DropdownItem>
              <DropdownItem icon={<Icon name="download" size={16} />} onClick={() => handleExport('json')}>
                Export JSON
              </DropdownItem>
            </>
          )}
        </Dropdown>
      )}
      {permissions.canCreate && (
        <Button variant="primary" size="sm" icon={<Icon name="plus" size={15} />} onClick={() => setShowAddDialog(true)}>
          Add employee
        </Button>
      )}
    </>
  )

  const nameCell = (emp: EmployeeRosterEmployee) => (
    <div className="flex items-center gap-2.5">
      <Avatar name={employeeDisplayName(emp)} size="md" />
      <div className="min-w-0">
        <Link href={`/employees/${emp.employee_id}`} className="text-ui font-semibold text-text-strong hover:text-primary">
          {employeeListName(emp)}
        </Link>
        {/* Pending only while the email address stands in for a name; a preferred
            name on its own is enough to name someone. */}
        {!hasNameToShow(emp) && <span className="text-meta text-text-soft ml-1">(pending)</span>}
      </div>
    </div>
  )

  // The status badge, then what can be done about it: an Onboarding row says when its invite went
  // and when it runs out, with Resend; a current employee with no login gets Send Portal Invite.
  const statusCell = (emp: EmployeeRosterEmployee) => (
    <>
      <Badge tone={employmentStatusTone(emp.status)} dot>{employmentStatusLabel(emp.status)}</Badge>
      {emp.status === 'Onboarding' && (
        <div className="mt-1">
          <InviteStatusLine invite={pendingInvites[emp.employee_id]} />
          {permissions.canEdit && <ResendInviteButton employeeId={emp.employee_id} />}
        </div>
      )}
      {emp.right_to_work_expiry && (
        <div className="mt-1"><RightToWorkExpiryBadge flag={emp.right_to_work_expiry} /></div>
      )}
      {!emp.auth_user_id && permissions.canEdit && ['Active', 'Started Separation'].includes(emp.status) && (
        <div className="mt-1"><PortalInviteButton employeeId={emp.employee_id} /></div>
      )}
    </>
  )

  const rosterColumns: Column<EmployeeRosterEmployee>[] = [
    { key: 'employee', header: 'Employee', cell: nameCell },
    { key: 'role', header: 'Role', cell: (emp) => emp.job_title || NO_VALUE },
    {
      key: 'start',
      header: 'Start Date',
      cell: (emp) => (
        <>
          <div className="text-ui">{emp.employment_start_date ? formatDate(emp.employment_start_date) : NO_VALUE}</div>
          <div className="text-meta text-text-soft">{calculateLengthOfService(emp.employment_start_date)}</div>
        </>
      ),
    },
    { key: 'holiday', header: 'Holiday', cell: (emp) => countOf(emp.holiday_days_current_year ?? 0, 'day', 'days') },
    { key: 'status', header: 'Status', cell: statusCell },
  ]

  const renderRosterCard = (emp: EmployeeRosterEmployee) => (
    <div className="space-y-2 border-b border-border p-4">
      {nameCell(emp)}
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-meta">
        <dt className="text-text-muted">Role</dt>
        <dd className="text-text">{emp.job_title || NO_VALUE}</dd>
        <dt className="text-text-muted">Start date</dt>
        <dd className="text-text">{emp.employment_start_date ? formatDate(emp.employment_start_date) : NO_VALUE}</dd>
        <dt className="text-text-muted">Holiday</dt>
        <dd className="text-text">{countOf(emp.holiday_days_current_year ?? 0, 'day', 'days')}</dd>
      </dl>
      <div>{statusCell(emp)}</div>
    </div>
  )

  return (
    <>
      <PageLayout
        title="Employees"
        subtitle="Employees: the team roster"
        navItems={EMPLOYEES_NAV}
        headerActions={headerActions}
        // A failed load keeps the header and says so, rather than showing an empty roster.
        error={initialError ?? null}
        onRetry={() => router.refresh()}
      >
        {settingsSlot}

        <StatGrid columns={4}>
          <Stat label="Active" value={String(roster.statusCounts.active)} />
          <Stat label="Onboarding" value={String(roster.statusCounts.onboarding)} />
          <Stat label="Former" value={String(roster.statusCounts.former)} />
          <Stat label="Total" value={String(roster.statusCounts.all)} />
        </StatGrid>

        {/* Filters: status and search, directly above the list they filter */}
        <div className="flex flex-wrap items-end gap-3">
          {/* Five options with counts are wider than a phone, so the switch scrolls sideways
              rather than pushing the page wider than the screen. */}
          <div className="max-w-full overflow-x-auto">
            <Segmented
              aria-label="Employment status"
              options={[
                { id: 'all', label: `All (${roster.statusCounts.all})` },
                { id: 'Active', label: `Active (${roster.statusCounts.active})` },
                { id: 'Onboarding', label: `Onboarding (${roster.statusCounts.onboarding})` },
                { id: 'Started Separation', label: `On Notice (${roster.statusCounts.startedSeparation})` },
                { id: 'Former', label: `Former (${roster.statusCounts.former})` },
              ]}
              value={selectedStatus}
              onChange={(status) => updateFilters({ status: status as EmployeeStatus })}
            />
          </div>
          <SearchInput
            value={searchTerm}
            onChange={(v) => updateFilters({ search: v })}
            debounceDelay={350}
            aria-label="Search employees"
            placeholder="Search by name, role..."
            className="w-full sm:w-60"
          />
          {/* Everyone who matches, across every page; the page itself holds at most 50. */}
          <span className="ml-auto self-center text-xs text-text-muted">
            {countOf(roster.pagination.totalCount, 'employee', 'employees')}
          </span>
        </div>

        <Card padding="none">
          {currentEmployees.length === 0 ? (
            <Empty
              size="sm"
              title={roster.statusCounts.all > 0 ? 'No employees match these filters' : 'No employees yet'}
              description={
                roster.statusCounts.all > 0
                  ? 'Try another search or status.'
                  : 'Add your first employee with Add employee.'
              }
            />
          ) : (
            <>
              <DataTable<EmployeeRosterEmployee>
                data={currentEmployees}
                columns={rosterColumns}
                getRowKey={(emp) => emp.employee_id}
                clickableRows
                onRowClick={(emp) => router.push(`/employees/${emp.employee_id}`)}
                bordered={false}
                // Cards below the sm breakpoint: five columns do not fit a phone.
                mobileBreakpoint={640}
                renderMobileCard={renderRosterCard}
              />
              {roster.pagination.totalPages > 1 && (
                <TablePagination
                  page={currentPage}
                  totalPages={roster.pagination.totalPages}
                  totalItems={roster.pagination.totalCount}
                  pageSize={pageSize}
                  onPageChange={(page) => updateFilters({ page })}
                />
              )}
            </>
          )}
        </Card>
      </PageLayout>

      <AddEmployeeDialog
        open={showAddDialog}
        onClose={() => setShowAddDialog(false)}
        onInvite={() => { setShowAddDialog(false); setShowInviteModal(true) }}
        onEnterDetails={() => { setShowAddDialog(false); router.push('/employees/new') }}
      />

      {showInviteModal && (
        <InviteEmployeeModal
          onClose={() => setShowInviteModal(false)}
          onSuccess={() => { setShowInviteModal(false); router.refresh() }}
        />
      )}
    </>
  )
}
