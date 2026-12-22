'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Card, CardBody, CardHeader, PageLoading, toast } from '@/ds'
import {
  getEmployeeHolidaysTabData,
  getEmployeePayTabData,
  getEmployeeReliabilityTabData,
} from '@/app/actions/employee-profile'
import { getLeaveRequests, type LeaveRequest } from '@/app/actions/leave'
import { getSigningDocumentsForSubject } from '@/app/actions/signing'
import { getTillStaffAccess } from '@/app/actions/till-staff-access'
import EmployeePayTab from '@/components/features/employees/EmployeePayTab'
import EmployeeHolidaysTab from '@/components/features/employees/EmployeeHolidaysTab'
import EmployeeReliabilityTab from '@/components/features/employees/EmployeeReliabilityTab'
import EmployeeTillTab from '@/components/features/employees/EmployeeTillTab'
import { EmployeeSigningTab, type EmployeeSigningTabProps } from '@/components/features/signing/EmployeeSigningTab'

/*
 * The heavier tabs on an employee record load their own data when they are opened, the way the
 * Training and Onboarding tabs do, so the record page does not wait for every tab's data. Only the
 * open tab is mounted (the DS Tabs renders the active panel alone), so a closed tab reads nothing.
 */

type LoadResult<T> = { data?: T; error?: string }

type LoadState<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: T }

/**
 * Runs `load` when the tab mounts, and again on `reload()`. A reload keeps the data on screen while
 * it reads, so an open form is not thrown away; a failed reload says so and keeps the old data.
 */
export function useTabLoader<T>(load: () => Promise<LoadResult<T>>, failMessage: string) {
  const [state, setState] = useState<LoadState<T>>({ status: 'loading' })
  const loadRef = useRef(load)
  loadRef.current = load
  // Only the latest read may write: a slow first read must not overwrite a newer one.
  const latest = useRef(0)

  const run = useCallback(
    async (silent: boolean): Promise<void> => {
      const id = ++latest.current
      let next: LoadState<T>
      try {
        const result = await loadRef.current()
        next = result.error || result.data === undefined
          ? { status: 'error', message: result.error ?? failMessage }
          : { status: 'ready', data: result.data }
      } catch {
        next = { status: 'error', message: failMessage }
      }
      if (id !== latest.current) return
      if (silent && next.status === 'error') {
        toast.error(next.message)
        return
      }
      setState(next)
    },
    [failMessage],
  )

  useEffect(() => {
    void run(false)
  }, [run])

  const reload = useCallback(() => {
    void run(true)
  }, [run])

  return { state, reload }
}

function TabLoading({ title, label }: { title: string; label: string }): React.JSX.Element {
  return (
    <Card>
      <CardHeader title={title} />
      <PageLoading inline label={label} />
    </Card>
  )
}

function TabError({ title, message }: { title: string; message: string }): React.JSX.Element {
  return (
    <Card>
      <CardHeader title={title} />
      <CardBody>
        <Alert tone="danger" title="Could not load this section">{message}</Alert>
      </CardBody>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Pay
// ---------------------------------------------------------------------------

interface LazyEmployeePayTabProps {
  employeeId: string
  canEdit: boolean
  readOnlyReason: string | null
}

export function LazyEmployeePayTab({ employeeId, canEdit, readOnlyReason }: LazyEmployeePayTabProps): React.JSX.Element {
  const { state, reload } = useTabLoader(
    () => getEmployeePayTabData(employeeId),
    'The pay details could not be loaded. Refresh the page to try again.',
  )

  if (state.status === 'loading') return <TabLoading title="Pay Settings" label="Loading pay details" />
  if (state.status === 'error') return <TabError title="Pay Settings" message={state.message} />

  const { data } = state
  return (
    <EmployeePayTab
      employeeId={employeeId}
      canEdit={canEdit}
      initialPaySettings={data.paySettings}
      initialOverrides={data.overrides}
      currentRate={data.currentRate}
      currentRateError={data.currentRateError}
      readOnlyReason={readOnlyReason}
      loadError={data.loadError}
      onChanged={reload}
    />
  )
}

// ---------------------------------------------------------------------------
// Holidays
// ---------------------------------------------------------------------------

interface LazyEmployeeHolidaysTabProps {
  employeeId: string
  /** A former employee: nothing new may be booked, whatever the viewer's permission. */
  isFormer: boolean
  onboardingTimeOff: { answer: string; answeredAt: string } | null
}

type YearRequestsStatus = { year: number; status: 'loading' } | { year: number; status: 'error'; message: string } | null

export function LazyEmployeeHolidaysTab({ employeeId, isFormer, onboardingTimeOff }: LazyEmployeeHolidaysTabProps): React.JSX.Element {
  const { state, reload } = useTabLoader(
    () => getEmployeeHolidaysTabData(employeeId),
    'The holidays could not be loaded. Refresh the page to try again.',
  )
  // Requests for years other than the current one, read when that year is chosen.
  const [otherYears, setOtherYears] = useState<Record<number, LeaveRequest[]>>({})
  const [yearStatus, setYearStatus] = useState<YearRequestsStatus>(null)
  const selectedYear = useRef<number | null>(null)
  const currentYear = state.status === 'ready' ? state.data.holidayYear : null

  const fetchYear = useCallback(
    async (year: number): Promise<void> => {
      setYearStatus({ year, status: 'loading' })
      let next: YearRequestsStatus = null
      try {
        const result = await getLeaveRequests({ employeeId, holidayYear: year })
        if (result.success) {
          setOtherYears((prev) => ({ ...prev, [year]: result.data }))
        } else {
          next = { year, status: 'error', message: result.error }
        }
      } catch {
        next = { year, status: 'error', message: 'The holiday requests could not be loaded. Refresh the page to try again.' }
      }
      setYearStatus((current) => (current?.year === year ? next : current))
    },
    [employeeId],
  )

  const handleYearChange = (year: number): void => {
    selectedYear.current = year
    if (year === currentYear || otherYears[year]) return
    void fetchYear(year)
  }

  // After a booking, read the totals and this year's requests again, and the chosen year's too.
  const handleChanged = (): void => {
    reload()
    setOtherYears({})
    const year = selectedYear.current
    if (year !== null && year !== currentYear) void fetchYear(year)
  }

  if (state.status === 'loading') return <TabLoading title="Holidays" label="Loading holidays" />
  if (state.status === 'error') return <TabError title="Holidays" message={state.message} />

  const { data } = state
  const leaveRequests = [...data.leaveRequests, ...Object.values(otherYears).flat()]
  return (
    <EmployeeHolidaysTab
      employeeId={employeeId}
      canCreateLeave={data.canCreateLeave && !isFormer}
      leaveRequests={leaveRequests}
      leaveDays={data.leaveDays}
      paySettings={data.paySettings}
      rotaSettings={data.rotaSettings}
      loadError={data.loadError}
      onboardingTimeOff={onboardingTimeOff}
      onYearChange={handleYearChange}
      yearRequestsStatus={yearStatus}
      onChanged={handleChanged}
    />
  )
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

type LazyEmployeeSigningTabProps = Omit<EmployeeSigningTabProps, 'documents' | 'loadError' | 'onChanged'>

export function LazyEmployeeSigningTab(props: LazyEmployeeSigningTabProps): React.JSX.Element {
  const { employeeId } = props
  // A failed list is the tab's own business (it says so above the send options), so the loader
  // always succeeds and hands the error on.
  const { state, reload } = useTabLoader(async () => {
    const result = await getSigningDocumentsForSubject('employee', employeeId)
    return { data: { documents: result.data ?? [], error: result.error ?? null } }
  }, 'The documents for signature could not be loaded. Refresh the page to try again.')

  if (state.status === 'loading') return <TabLoading title="Documents for Signature" label="Loading documents for signature" />
  if (state.status === 'error') return <TabError title="Documents for Signature" message={state.message} />

  return <EmployeeSigningTab {...props} documents={state.data.documents} loadError={state.data.error} onChanged={reload} />
}

// ---------------------------------------------------------------------------
// Till
// ---------------------------------------------------------------------------

export function LazyEmployeeTillTab({ employeeId }: { employeeId: string }): React.JSX.Element {
  // The Till tab shows its own load error, so the loader hands it on.
  const { state } = useTabLoader(async () => {
    const result = await getTillStaffAccess(employeeId)
    return { data: { settings: result.data ?? null, error: result.error ?? null } }
  }, 'Could not load till access. Refresh the page to try again.')

  if (state.status === 'loading') return <TabLoading title="Till" label="Loading till access" />
  if (state.status === 'error') return <TabError title="Till" message={state.message} />

  return <EmployeeTillTab employeeId={employeeId} settings={state.data.settings} loadError={state.data.error} />
}

// ---------------------------------------------------------------------------
// Reliability
// ---------------------------------------------------------------------------

export function LazyEmployeeReliabilityTab({ employeeId }: { employeeId: string }): React.JSX.Element {
  const { state } = useTabLoader(
    () => getEmployeeReliabilityTabData(employeeId),
    'The reliability record could not be loaded. Refresh the page to try again.',
  )

  if (state.status === 'loading') return <TabLoading title="Reliability" label="Loading reliability" />
  if (state.status === 'error') return <TabError title="Reliability" message={state.message} />

  return <EmployeeReliabilityTab reliability={state.data} />
}
