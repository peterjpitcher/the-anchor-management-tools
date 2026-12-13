'use client'

import { useEffect, useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  Alert,
  Stat,
  StatGrid,
  Card,
  CardBody,
  CardHeader,
  PageLayout,
  PageLoading,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  Badge,
  ProgressBar,
  Empty,
  Button,
  Modal,
  Field,
  Input,
  Textarea,
  Select,
  Checkbox,
  Segmented,
  RowActions,
  ConfirmDialog,
  toast,
} from '@/ds'
import { RevenueChart } from '@/ds/composites/Chart'
import { Icon } from '@/ds/icons'
import { usePermissions } from '@/contexts/PermissionContext'
import { createTimeEntry, createMileageEntry, createOneOffCharge, deleteEntry, updateEntry } from '@/app/actions/oj-projects/entries'
import type { OJClientOption } from '@/app/actions/oj-projects/clients'
import { formatDateDdMmmmYyyy, getTodayIsoDate } from '@/lib/dateUtils'
import {
  DEFAULT_WORK_HISTORY_DAYS,
  WORK_HISTORY_RANGES,
  getWorkHistoryRange,
  type WorkHistoryBucket,
  type WorkHistoryRangeDays,
} from '@/lib/oj-projects/date-ranges'
import { getEntryDatePeriod, isProjectSelectableForEntryDate } from '@/lib/oj-projects/retainers'
import { DEFAULT_HOURLY_RATE_EX_VAT, DEFAULT_MILEAGE_RATE, resolveRate } from '@/lib/oj-projects/rates'
import { clearPendingNavigation, rememberPendingNavigation } from '@/lib/navigation-recovery'
import { invoiceStatusLabel } from '@/lib/invoices/status-ui'
import { ojProjectsLayout } from '../_shared/nav'
import { ojBillable, ojBudgetTone, ojEntryStatus, ojEntryType, ojProjectStatus } from '../_shared/status-ui'

/** This tab's page chrome: the same title, subtitle and tabs in every state. */
const LAYOUT = ojProjectsLayout('overview')

function formatCurrency(value: number): string {
  return `£${value.toFixed(2)}`
}

function minutesToHoursInput(minutes: unknown): string {
  const value = Number(minutes || 0)
  if (!Number.isFinite(value) || value <= 0) return ''
  const hours = value / 60
  return Number.isInteger(hours) ? String(hours) : String(Number(hours.toFixed(2)))
}

function hoursInputToMinutes(value: string): string {
  const hours = Number(value)
  if (!Number.isFinite(hours)) return ''
  return String(Math.round(hours * 60))
}

function isEntryBillable(entry: any): boolean {
  return entry.billable !== false
}

interface ProjectsOverviewProps {
  projects: any[]
  entries: any[]
  workTypes: any[]
  clients: OJClientOption[]
  selectedVendorId: string
  workHistory: WorkHistoryBucket[]
  workHistoryDays: WorkHistoryRangeDays
  /** Every unbilled billable entry, not just this month's. */
  billableUnbilledCount: number
  /** Set when a load failed, so the page says so rather than showing empty lists. */
  loadError?: string
}

function createBlankEntryForm(vendorId = '') {
  return {
    vendor_id: vendorId,
    project_id: '',
    entry_date: getTodayIsoDate(),
    duration_hours: '',
    miles: '',
    amount_ex_vat: '',
    work_type_id: '',
    description: '',
    internal_notes: '',
    billable: true,
  }
}

export function ProjectsOverview({
  projects,
  entries,
  workTypes,
  clients,
  selectedVendorId,
  workHistory,
  workHistoryDays,
  billableUnbilledCount,
  loadError,
}: ProjectsOverviewProps): React.ReactElement {
  const router = useRouter()
  const { hasPermission } = usePermissions()
  const canCreate = hasPermission('oj_projects', 'create')
  const canEdit = hasPermission('oj_projects', 'edit')
  const canDelete = hasPermission('oj_projects', 'delete')

  const [isPending, startTransition] = useTransition()
  const [clientFilterValue, setClientFilterValue] = useState(selectedVendorId)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [lastCreateVendorId, setLastCreateVendorId] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [createType, setCreateType] = useState<'time' | 'mileage' | 'one_off'>('time')
  const [saving, setSaving] = useState(false)
  const [createForm, setCreateForm] = useState(createBlankEntryForm)
  const [editOpen, setEditOpen] = useState(false)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [editForm, setEditForm] = useState({
    id: '',
    entry_type: 'time' as string,
    vendor_id: '',
    project_id: '',
    entry_date: '',
    duration_hours: '',
    miles: '',
    amount_ex_vat: '',
    work_type_id: '',
    description: '',
    internal_notes: '',
    billable: true,
    linked_invoice_id: '',
    linked_invoice_number: '',
    linked_invoice_status: '',
  })

  useEffect(() => {
    setClientFilterValue(selectedVendorId)
    clearPendingNavigation()
  }, [selectedVendorId])

  const vendors = useMemo(() => {
    const map = new Map<string, string>()
    clients.forEach((client) => map.set(client.id, client.name))
    projects.forEach((p: any) => {
      if (p.vendor?.id && p.vendor?.name) map.set(p.vendor.id, p.vendor.name)
    })
    entries.forEach((entry: any) => {
      if (entry.vendor?.id && entry.vendor?.name) map.set(entry.vendor.id, entry.vendor.name)
    })
    // A filtered client with no entries and no projects would otherwise drop out of the
    // options and silently snap the dropdown back to "All clients".
    if (selectedVendorId && !map.has(selectedVendorId)) map.set(selectedVendorId, 'Selected client')
    return Array.from(map, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [clients, entries, projects, selectedVendorId])

  const addableProjects = useMemo(
    () => projects.filter((p: any) => p.status !== 'completed' && p.status !== 'archived'),
    [projects],
  )

  function projectMatchesEntryContext(project: any, vendorId: string, entryDate: string): boolean {
    if (vendorId && project.vendor_id !== vendorId) return false
    return isProjectSelectableForEntryDate(project, entryDate)
  }

  function keepProjectForEntryDate(projectId: string, vendorId: string, entryDate: string): string {
    if (!projectId) return ''
    const project = addableProjects.find((item: any) => item.id === projectId)
    return project && projectMatchesEntryContext(project, vendorId, entryDate) ? projectId : ''
  }

  const createProjectOptions = addableProjects.filter((p: any) =>
    projectMatchesEntryContext(p, createForm.vendor_id, createForm.entry_date),
  )

  const editProjectOptions = addableProjects.filter((p: any) =>
    projectMatchesEntryContext(p, editForm.vendor_id, editForm.entry_date),
  )
  const deleteEntryTarget = deleteId ? entries.find((entry) => entry.id === deleteId) : null

  function openCreate(): void {
    setCreateForm(createBlankEntryForm(selectedVendorId || lastCreateVendorId))
    setCreateType('time')
    setCreateOpen(true)
  }

  function openEdit(entry: any): void {
    if (!isEntryEditable(entry)) {
      toast.error('Only unbilled or unpaid invoiced entries can be edited')
      return
    }

    setEditForm({
      id: entry.id,
      entry_type: entry.entry_type,
      vendor_id: entry.vendor_id,
      project_id: entry.project && !isProjectSelectableForEntryDate(entry.project, entry.entry_date) ? '' : entry.project_id,
      entry_date: entry.entry_date,
      duration_hours: minutesToHoursInput(entry.duration_minutes_raw ?? entry.duration_minutes_rounded),
      miles: entry.miles != null ? String(entry.miles) : '',
      amount_ex_vat: entry.amount_ex_vat_snapshot != null ? String(entry.amount_ex_vat_snapshot) : '',
      work_type_id: entry.work_type_id || '',
      description: entry.description || '',
      internal_notes: entry.internal_notes || '',
      billable: entry.billable ?? true,
      linked_invoice_id: entry.invoice?.id || '',
      linked_invoice_number: entry.invoice?.invoice_number || '',
      linked_invoice_status: entry.invoice?.status || '',
    })
    setEditOpen(true)
  }

  /**
   * Filter state lives in the URL. `replace` rather than `push` keeps the Back button
   * pointing at wherever the user came from instead of at every filter they tried.
   */
  function applyFilters(next: { vendorId?: string; days?: WorkHistoryRangeDays }): void {
    const vendorId = next.vendorId ?? clientFilterValue
    const days = next.days ?? workHistoryDays
    const params = new URLSearchParams()
    if (vendorId) params.set('client', vendorId)
    if (days !== DEFAULT_WORK_HISTORY_DAYS) params.set('range', String(days))
    const query = params.toString()
    const destination = query ? `/oj-projects?${query}` : '/oj-projects'
    rememberPendingNavigation(destination)
    startTransition(() => {
      router.replace(destination, { scroll: false })
    })
  }

  function reload(): void {
    startTransition(() => {
      router.refresh()
    })
  }

  function handleClientFilterChange(vendorId: string): void {
    setClientFilterValue(vendorId)
    setLastCreateVendorId(vendorId)
    applyFilters({ vendorId })
  }

  async function handleCreateSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    setSaving(true)
    try {
      const fd = new FormData()
      fd.append('vendor_id', createForm.vendor_id)
      fd.append('project_id', createForm.project_id)
      fd.append('entry_date', createForm.entry_date)
      fd.append('description', createForm.description)
      fd.append('internal_notes', createForm.internal_notes)
      fd.append('billable', String(createForm.billable))

      let res: any
      if (createType === 'time') {
        fd.append('duration_minutes', hoursInputToMinutes(createForm.duration_hours))
        if (createForm.work_type_id) fd.append('work_type_id', createForm.work_type_id)
        res = await createTimeEntry(fd)
      } else if (createType === 'mileage') {
        fd.append('miles', createForm.miles)
        res = await createMileageEntry(fd)
      } else {
        fd.append('amount_ex_vat', createForm.amount_ex_vat)
        res = await createOneOffCharge(fd)
      }

      if (res.error) throw new Error(res.error)
      const submittedVendorId = createForm.vendor_id
      toast.success(
        selectedVendorId && selectedVendorId !== submittedVendorId
          ? 'Entry created. It is hidden by the current client filter.'
          : 'Entry created'
      )
      setLastCreateVendorId(submittedVendorId)
      setCreateForm(createBlankEntryForm(submittedVendorId))
      setCreateOpen(false)
      reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create entry')
    } finally {
      setSaving(false)
    }
  }

  async function handleEditSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    setSaving(true)
    try {
      const fd = new FormData()
      fd.append('id', editForm.id)
      fd.append('entry_type', editForm.entry_type)
      fd.append('vendor_id', editForm.vendor_id)
      fd.append('project_id', editForm.project_id)
      fd.append('entry_date', editForm.entry_date)
      fd.append('description', editForm.description)
      fd.append('internal_notes', editForm.internal_notes)
      fd.append('billable', String(editForm.billable))

      if (editForm.entry_type === 'time') {
        fd.append('duration_minutes', hoursInputToMinutes(editForm.duration_hours))
        fd.append('work_type_id', editForm.work_type_id)
      } else if (editForm.entry_type === 'mileage') {
        fd.append('miles', editForm.miles)
      } else {
        fd.append('amount_ex_vat', editForm.amount_ex_vat)
      }

      const res = await updateEntry(fd)
      if ('error' in res && res.error) throw new Error(res.error)
      const invoiceRevision = 'invoiceRevision' in res ? res.invoiceRevision : undefined
      toast.success(
        invoiceRevision
          ? invoiceRevision.mode === 'replacement'
            ? `Entry updated; ${invoiceRevision.voided_invoice_number} voided and draft ${invoiceRevision.invoice_number} created`
            : `Entry updated; ${invoiceRevision.invoice_number} recalculated`
          : 'Entry updated'
      )
      setEditOpen(false)
      reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update entry')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(): Promise<void> {
    if (!deleteId) return
    try {
      const fd = new FormData()
      fd.append('id', deleteId)
      const res = await deleteEntry(fd)
      if ('error' in res && res.error) throw new Error(res.error)
      const invoiceRevision = 'invoiceRevision' in res ? res.invoiceRevision : undefined
      toast.success(
        invoiceRevision
          ? invoiceRevision.mode === 'replacement'
            ? `Entry deleted; ${invoiceRevision.voided_invoice_number} voided and draft ${invoiceRevision.invoice_number} created`
            : `Entry deleted; ${invoiceRevision.invoice_number} recalculated`
          : 'Entry deleted'
      )
      setDeleteId(null)
      reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete entry')
    }
  }

  const visibleProjects = useMemo(
    () => selectedVendorId ? projects.filter((p) => p.vendor_id === selectedVendorId) : projects,
    [projects, selectedVendorId],
  )

  const currentPeriod = getEntryDatePeriod(getTodayIsoDate())

  const activeProjects = useMemo(
    () => visibleProjects.filter((p) => {
      if (p.status !== 'active') return false
      if (!p.is_retainer) return true
      return p.retainer_period_yyyymm === currentPeriod
    }),
    [currentPeriod, visibleProjects],
  )

  const totalHours = useMemo(() => {
    let hours = 0
    for (const entry of entries) {
      if (entry.entry_type === 'time') {
        hours += Number(entry.duration_minutes_rounded || 0) / 60
      }
    }
    return Math.round(hours * 100) / 100
  }, [entries])

  const workHistoryRange = getWorkHistoryRange(workHistoryDays)
  const workHistoryDescription = `Hours per ${workHistoryRange.bucketNoun} over the last ${workHistoryRange.label}`
  const hasLoggedHours = workHistory.some((bucket) => bucket.amount > 0)
  const selectedVendorName = vendors.find((vendor) => vendor.id === selectedVendorId)?.name

  const revenueThisMonth = useMemo(() => {
    let total = 0
    for (const project of visibleProjects) {
      total += Number(project.billed_this_month_ex_vat || 0)
    }
    return Math.round(total * 100) / 100
  }, [visibleProjects])

  function isEntryEditable(entry: any): boolean {
    if (entry.status === 'unbilled') return true
    if (!['billed', 'billing_pending'].includes(String(entry.status))) return false
    if (!entry.invoice_id || !entry.invoice) return false
    const invoiceStatus = String(entry.invoice.status || '')
    if (['paid', 'partially_paid', 'void', 'written_off'].includes(invoiceStatus)) return false
    return true
  }

  function entryAmount(entry: any): number {
    if (entry.entry_type === 'time') {
      return (Number(entry.duration_minutes_rounded || 0) / 60) * Number(entry.hourly_rate_ex_vat_snapshot || 0)
    }
    if (entry.entry_type === 'mileage') {
      return Number(entry.miles || 0) * resolveRate(entry.mileage_rate_snapshot, DEFAULT_MILEAGE_RATE)
    }
    return Number(entry.amount_ex_vat_snapshot || 0)
  }

  const newEntryButton = canCreate ? (
    <Button variant="primary" size="sm" icon={<Icon name="plus" size={16} />} onClick={openCreate}>
      New Entry
    </Button>
  ) : undefined

  if (loadError) {
    return (
      <PageLayout {...LAYOUT}>
        <Alert tone="danger" title="Could not load OJ Projects">
          {loadError}
        </Alert>
      </PageLayout>
    )
  }

  return (
    <PageLayout {...LAYOUT} headerActions={newEntryButton}>
      {/* The client filter drives every figure, chart and list below it. */}
      <div className="flex flex-wrap items-end gap-3">
        <Select
          label="Client"
          value={clientFilterValue}
          onChange={(e) => handleClientFilterChange(e.target.value)}
          disabled={isPending}
          options={[
            { label: 'All clients', value: '' },
            ...vendors.map((v) => ({ label: v.name, value: v.id })),
          ]}
          className="min-w-[220px]"
        />
      </div>

      <StatGrid columns={4}>
        <Stat label="Active Projects" value={String(activeProjects.length)} icon={<Icon name="briefcase" size={20} />} />
        <Stat label="Hours This Month" value={totalHours.toFixed(1)} icon={<Icon name="clock" size={20} />} />
        <Stat label="Revenue This Month" value={formatCurrency(revenueThisMonth)} icon={<Icon name="pound" size={20} />} />
        <Stat label="Billable Unbilled" value={String(billableUnbilledCount)} icon={<Icon name="clock" size={20} />} hint="All unbilled work, not just this month" />
      </StatGrid>

      <Card>
        <CardHeader
          title="Work History"
          subtitle={`${workHistoryDescription} · ${selectedVendorName || 'All clients'}`}
          action={(
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={historyOpen}
              aria-controls="oj-projects-work-history"
              aria-label={historyOpen ? 'Hide work history chart' : 'Show work history chart'}
              iconRight={<Icon name={historyOpen ? 'chevronUp' : 'chevronDown'} size={14} />}
              onClick={() => setHistoryOpen((open) => !open)}
            >
              {historyOpen ? 'Hide Chart' : 'Show Chart'}
            </Button>
          )}
        />
        {historyOpen && (
          <div id="oj-projects-work-history">
            <CardBody className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span id="oj-projects-work-history-period" className="text-ui font-medium text-text">Period</span>
                <Segmented
                  options={WORK_HISTORY_RANGES.map((range) => ({ id: String(range.days), label: range.label }))}
                  value={String(workHistoryDays)}
                  onChange={(id) => applyFilters({ days: Number(id) as WorkHistoryRangeDays })}
                  size="sm"
                  aria-labelledby="oj-projects-work-history-period"
                />
              </div>
              {isPending ? (
                <PageLoading inline label="Loading work history" />
              ) : hasLoggedHours ? (
                <figure
                  aria-label={`${workHistoryDescription} for ${selectedVendorName || 'all clients'}`}
                >
                  <RevenueChart
                    data={workHistory}
                    height={240}
                    barSize={workHistoryRange.granularity === 'day' ? 18 : 28}
                    valueFormatter={(value) => `${value.toLocaleString('en-GB', { maximumFractionDigits: 2 })}h`}
                  />
                  <figcaption className="sr-only">
                    {workHistory
                      .filter((bucket) => bucket.amount > 0)
                      .map((bucket) => `${bucket.day}: ${bucket.amount} hours`)
                      .join(', ')}
                  </figcaption>
                </figure>
              ) : (
                <Empty
                  icon="chart"
                  title="No hours for this period"
                  description={`There are no time entries for this view in the last ${workHistoryRange.label}.`}
                  size="sm"
                  variant="minimal"
                />
              )}
            </CardBody>
          </div>
        )}
      </Card>

      {/* Recent Projects */}
      <Card>
        <CardHeader title="Active Projects" />
        {activeProjects.length === 0 ? (
          <Empty size="sm" title="No active projects" description="No projects are currently active." />
        ) : (
          <>
            <div className="divide-y divide-border px-pad-card py-3 md:hidden">
              {activeProjects.map((project) => {
                const budgetHours = Number(project.budget_hours || 0)
                const usedHours = Number(project.total_hours_used || 0)
                const budgetMoney = Number(project.budget_ex_vat || 0)
                const spentMoney = Number(project.total_spend_ex_vat || 0)
                const billedThisMonth = Number(project.billed_this_month_ex_vat || 0)
                const hasBudget = budgetHours > 0 || budgetMoney > 0
                const progress = budgetHours > 0
                  ? Math.min((usedHours / budgetHours) * 100, 100)
                  : budgetMoney > 0
                    ? Math.min((spentMoney / budgetMoney) * 100, 100)
                    : 0

                return (
                  <div key={project.id} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <Link
                          href={`/oj-projects/projects/${project.id}`}
                          className="font-medium text-text hover:text-primary hover:underline"
                        >
                          {project.project_name}
                        </Link>
                        <p className="text-xs text-text-muted">{project.vendor?.name || 'Unknown'}</p>
                      </div>
                      <Badge tone={ojProjectStatus(project.status).tone}>{ojProjectStatus(project.status).label}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                      <span><span className="text-text-muted">Billed:</span> {formatCurrency(billedThisMonth)}</span>
                      <span><span className="text-text-muted">Hours:</span> {usedHours.toFixed(1)}h</span>
                    </div>
                    {hasBudget ? (
                      <div className="flex flex-col gap-1">
                        <ProgressBar value={progress} tone={ojBudgetTone(progress)} />
                        <span className="text-xs text-text-muted">
                          {budgetHours > 0
                            ? `${usedHours.toFixed(1)}h / ${budgetHours.toFixed(1)}h`
                            : `${formatCurrency(spentMoney)} / ${formatCurrency(budgetMoney)}`}
                        </span>
                      </div>
                    ) : (
                      <span className="text-xs italic text-text-muted">No budget</span>
                    )}
                  </div>
                )
              })}
            </div>
            <Table className="hidden md:block">
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Client</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Budget</TableHead>
                  <TableHead>Billed This Month</TableHead>
                  <TableHead>Hours Used</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {activeProjects.map((project) => {
                  const budgetHours = Number(project.budget_hours || 0)
                  const usedHours = Number(project.total_hours_used || 0)
                  const budgetMoney = Number(project.budget_ex_vat || 0)
                  const spentMoney = Number(project.total_spend_ex_vat || 0)
                  const billedThisMonth = Number(project.billed_this_month_ex_vat || 0)
                  const hasBudget = budgetHours > 0 || budgetMoney > 0
                  const progress = budgetHours > 0
                    ? Math.min((usedHours / budgetHours) * 100, 100)
                    : budgetMoney > 0
                      ? Math.min((spentMoney / budgetMoney) * 100, 100)
                      : 0

                  return (
                    <TableRow
                      key={project.id}
                      className="cursor-pointer"
                      onClick={() => router.push(`/oj-projects/projects/${project.id}`)}
                    >
                      <TableCell className="font-medium">{project.project_name}</TableCell>
                      <TableCell>{project.vendor?.name || 'Unknown'}</TableCell>
                      <TableCell>
                        <Badge tone={ojProjectStatus(project.status).tone}>{ojProjectStatus(project.status).label}</Badge>
                      </TableCell>
                      <TableCell>
                        {hasBudget ? (
                          <div className="flex flex-col gap-1 min-w-[140px]">
                            <ProgressBar
                              value={progress}
                              tone={ojBudgetTone(progress)}
                            />
                            <span className="text-xs text-text-muted">
                              {budgetHours > 0
                                ? `${usedHours.toFixed(1)}h / ${budgetHours.toFixed(1)}h`
                                : `${formatCurrency(spentMoney)} / ${formatCurrency(budgetMoney)}`}
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs text-text-muted italic">No budget</span>
                        )}
                      </TableCell>
                      <TableCell className="font-medium">{formatCurrency(billedThisMonth)}</TableCell>
                      <TableCell>{usedHours.toFixed(1)}h</TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </>
        )}
      </Card>

      {/* Recent Entries */}
      <Card>
        <CardHeader title="Recent Entries" subtitle="This month" />
        {isPending ? (
          <PageLoading inline label="Loading entries" />
        ) : entries.length === 0 ? (
          <Empty
            size="sm"
            title="No entries for this period"
            description={
              selectedVendorId
                ? 'No entries recorded for this client this month.'
                : 'No entries recorded this month.'
            }
          />
        ) : (
          <>
            <div className="divide-y divide-border px-pad-card py-3 md:hidden">
              {entries.map((entry) => {
                const entryType = ojEntryType(entry.entry_type)
                const valueDisplay = entry.entry_type === 'time'
                  ? `${(Number(entry.duration_minutes_rounded || 0) / 60).toFixed(1)}h`
                  : entry.entry_type === 'mileage'
                    ? `${entry.miles} mi`
                    : '-'
                const billable = isEntryBillable(entry)

                return (
                  <div key={entry.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-medium text-text">{entry.project?.project_name || 'Unknown'}</p>
                        <p className="text-xs text-text-muted">
                          {entry.vendor?.name || 'Unknown'} &middot; {formatDateDdMmmmYyyy(entry.entry_date)}
                        </p>
                      </div>
                      <RowActions
                        actions={isEntryEditable(entry) ? [
                          canEdit && {
                            key: 'edit',
                            label: entry.status === 'unbilled' ? 'Edit entry' : 'Edit and revise invoice',
                            icon: <Icon name="edit" size={16} />,
                            onSelect: () => openEdit(entry),
                          },
                          canDelete && {
                            key: 'delete',
                            label: entry.status === 'unbilled' ? 'Delete entry' : 'Delete and revise invoice',
                            icon: <Icon name="trash" size={16} />,
                            tone: 'danger',
                            onSelect: () => setDeleteId(entry.id),
                          },
                        ] : []}
                      />
                    </div>
                    {entry.description && (
                      <p className="text-sm text-text-muted [overflow-wrap:anywhere]">{entry.description}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <Badge tone={entryType.tone}>{entryType.label}</Badge>
                      <span className="text-text-muted">{valueDisplay}</span>
                      <span className="font-medium">{formatCurrency(entryAmount(entry))}</span>
                      <Badge tone={ojBillable(billable).tone}>{ojBillable(billable).label}</Badge>
                      <Badge tone={ojEntryStatus(entry.status).tone}>{ojEntryStatus(entry.status).label}</Badge>
                      {entry.invoice?.invoice_number && (
                        <Link href={`/invoices/${entry.invoice.id}`} className="text-xs text-primary hover:underline">
                          {entry.invoice.invoice_number}
                        </Link>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
            <Table className="hidden md:block [&>table]:min-w-[1100px] [&>table]:table-fixed [&_td]:px-2 [&_th]:px-2">
            <colgroup>
              <col className="w-[9%]" />
              <col className="w-[16%]" />
              <col className="w-[11%]" />
              <col className="w-[6%]" />
              <col className="w-[8%]" />
              <col className="w-[8%]" />
              <col className="w-[9%]" />
              <col className="w-[21%]" />
              <col className="w-[7%]" />
              <col className="w-[5%]" />
            </colgroup>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Project</TableHead>
                <TableHead>Client</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Hours/Qty</TableHead>
                <TableHead>Amount</TableHead>
                <TableHead>Billing</TableHead>
                <TableHead>Notes</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-12">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((entry) => {
                const entryType = ojEntryType(entry.entry_type)
                let valueDisplay = ''
                if (entry.entry_type === 'time') {
                  valueDisplay = `${(Number(entry.duration_minutes_rounded || 0) / 60).toFixed(1)}h`
                } else if (entry.entry_type === 'mileage') {
                  valueDisplay = `${entry.miles} mi`
                } else {
                  valueDisplay = '-'
                }

                const billable = isEntryBillable(entry)

                return (
                  <TableRow key={entry.id}>
                    <TableCell>{formatDateDdMmmmYyyy(entry.entry_date)}</TableCell>
                    <TableCell className="whitespace-normal [overflow-wrap:anywhere]">
                      {entry.project?.project_name || 'Unknown'}
                    </TableCell>
                    <TableCell className="whitespace-normal [overflow-wrap:anywhere]">
                      {entry.vendor?.name || 'Unknown'}
                    </TableCell>
                    <TableCell>
                      <Badge tone={entryType.tone}>{entryType.label}</Badge>
                    </TableCell>
                    <TableCell className="font-medium">{valueDisplay}</TableCell>
                    <TableCell className="font-medium">{formatCurrency(entryAmount(entry))}</TableCell>
                    <TableCell>
                      <Badge tone={ojBillable(billable).tone}>{ojBillable(billable).label}</Badge>
                    </TableCell>
                    <TableCell className="whitespace-normal [overflow-wrap:anywhere] text-text-muted">
                      {entry.description || '-'}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col gap-1">
                        <Badge tone={ojEntryStatus(entry.status).tone}>{ojEntryStatus(entry.status).label}</Badge>
                        {entry.invoice?.invoice_number && (
                          <Link href={`/invoices/${entry.invoice.id}`} className="text-xs text-primary hover:underline">
                            {entry.invoice.invoice_number}
                          </Link>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {isEntryEditable(entry) && (
                        <RowActions
                          actions={[
                            canEdit && {
                              key: 'edit',
                              label: entry.status === 'unbilled' ? 'Edit entry' : 'Edit and revise invoice',
                              icon: <Icon name="edit" size={16} />,
                              onSelect: () => openEdit(entry),
                            },
                            canDelete && {
                              key: 'delete',
                              label: entry.status === 'unbilled' ? 'Delete entry' : 'Delete and revise invoice',
                              icon: <Icon name="trash" size={16} />,
                              tone: 'danger',
                              onSelect: () => setDeleteId(entry.id),
                            },
                          ]}
                        />
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
            </Table>
          </>
        )}
      </Card>

      {/* Create Entry Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="New Entry"
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="oj-overview-entry-create-form" variant="primary" loading={saving}>
              Create Entry
            </Button>
          </>
        }
      >
        <form id="oj-overview-entry-create-form" onSubmit={handleCreateSubmit} className="flex flex-col gap-4">
          <Segmented
            options={[
              { id: 'time', label: 'Time' },
              { id: 'mileage', label: 'Mileage' },
              { id: 'one_off', label: 'One-off' },
            ]}
            value={createType}
            onChange={(id) => setCreateType(id as 'time' | 'mileage' | 'one_off')}
            size="sm"
            aria-label="Entry type"
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Client" required>
              <Select
                value={createForm.vendor_id}
                onChange={(e) => {
                  const vendorId = e.target.value
                  setLastCreateVendorId(vendorId)
                  setCreateForm({ ...createForm, vendor_id: vendorId, project_id: '' })
                }}
                required
                options={[
                  { label: 'Select client...', value: '' },
                  ...vendors.map((v) => ({ label: v.name, value: v.id })),
                ]}
              />
            </Field>
            <Field label="Date" required>
              <Input
                type="date"
                value={createForm.entry_date}
                onChange={(e) => {
                  const entryDate = e.target.value
                  setCreateForm({
                    ...createForm,
                    entry_date: entryDate,
                    project_id: keepProjectForEntryDate(createForm.project_id, createForm.vendor_id, entryDate),
                  })
                }}
                required
              />
            </Field>
          </div>
          <Field label="Project">
            <Select
              value={createForm.project_id}
              onChange={(e) => setCreateForm({ ...createForm, project_id: e.target.value })}
              options={[
                { label: 'Current retainer / General Work', value: '' },
                ...createProjectOptions.map((p: any) => ({
                  label: `${p.project_code} - ${p.project_name}${p.status === 'paused' ? ' (paused)' : ''}`,
                  value: p.id,
                })),
              ]}
            />
          </Field>
          {createType === 'time' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Duration (hours)" required>
                <Input
                  type="number"
                  min="0.25"
                  step="0.25"
                  value={createForm.duration_hours}
                  onChange={(e) => setCreateForm({ ...createForm, duration_hours: e.target.value })}
                  placeholder="e.g. 1.5"
                  required
                />
              </Field>
              <Field label="Work Type">
                <Select
                  value={createForm.work_type_id}
                  onChange={(e) => setCreateForm({ ...createForm, work_type_id: e.target.value })}
                  options={[
                    { label: 'None', value: '' },
                    ...workTypes.filter((w: any) => w.is_active).map((w: any) => ({
                      label: w.name,
                      value: w.id,
                    })),
                  ]}
                />
              </Field>
            </div>
          )}
          {createType === 'mileage' && (
            <Field label="Miles" required>
              <Input
                type="number"
                min="0.1"
                step="0.1"
                value={createForm.miles}
                onChange={(e) => setCreateForm({ ...createForm, miles: e.target.value })}
                placeholder="e.g. 12.5"
                required
              />
            </Field>
          )}
          {createType === 'one_off' && (
            <Field label="Amount (ex VAT)" required>
              <Input
                type="number"
                min="0.01"
                step="0.01"
                value={createForm.amount_ex_vat}
                onChange={(e) => setCreateForm({ ...createForm, amount_ex_vat: e.target.value })}
                placeholder="e.g. 150.00"
                required
              />
            </Field>
          )}
          <Field label="Description">
            <Input
              value={createForm.description}
              onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })}
              placeholder="What was done..."
            />
          </Field>
          <Field label="Internal Notes">
            <Textarea
              value={createForm.internal_notes}
              onChange={(e) => setCreateForm({ ...createForm, internal_notes: e.target.value })}
              rows={2}
            />
          </Field>
          <Checkbox
            label="Billable"
            checked={createForm.billable}
            onChange={(checked) => setCreateForm({ ...createForm, billable: checked })}
          />
        </form>
      </Modal>

      {/* Edit Entry Modal */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="Edit Entry"
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setEditOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="oj-overview-entry-edit-form" variant="primary" loading={saving}>
              {editForm.linked_invoice_number
                ? editForm.linked_invoice_status === 'draft'
                  ? 'Save and Recalculate Draft'
                  : 'Save and Create Replacement Draft'
                : 'Save Changes'}
            </Button>
          </>
        }
      >
        <form id="oj-overview-entry-edit-form" onSubmit={handleEditSubmit} className="flex flex-col gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Entry Type">
              <Input value={editForm.entry_type} disabled />
            </Field>
            <Field label="Date" required>
              <Input
                type="date"
                value={editForm.entry_date}
                onChange={(e) => {
                  const entryDate = e.target.value
                  setEditForm({
                    ...editForm,
                    entry_date: entryDate,
                    project_id: keepProjectForEntryDate(editForm.project_id, editForm.vendor_id, entryDate),
                  })
                }}
                required
              />
            </Field>
          </div>

          {editForm.linked_invoice_number && (
            <Field label="Invoice">
              <Input
                value={`${editForm.linked_invoice_number}${editForm.linked_invoice_status ? ` (${invoiceStatusLabel(editForm.linked_invoice_status)})` : ''}`}
                disabled
              />
            </Field>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Client" required>
              <Select
                value={editForm.vendor_id}
                onChange={(e) => setEditForm({ ...editForm, vendor_id: e.target.value, project_id: '' })}
                required
                options={[
                  { label: 'Select client...', value: '' },
                  ...vendors.map((v) => ({ label: v.name, value: v.id })),
                ]}
              />
            </Field>
            <Field label="Project">
              <Select
                value={editForm.project_id}
                onChange={(e) => setEditForm({ ...editForm, project_id: e.target.value })}
                options={[
                  { label: 'Current retainer / General Work', value: '' },
                  ...editProjectOptions.map((p: any) => ({
                    label: `${p.project_code} - ${p.project_name}${p.status === 'paused' ? ' (paused)' : ''}`,
                    value: p.id,
                  })),
                ]}
              />
            </Field>
          </div>

          {editForm.entry_type === 'time' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Duration (hours)" required>
                <Input
                  type="number"
                  min="0.25"
                  step="0.25"
                  value={editForm.duration_hours}
                  onChange={(e) => setEditForm({ ...editForm, duration_hours: e.target.value })}
                  required
                />
              </Field>
              <Field label="Work Type">
                <Select
                  value={editForm.work_type_id}
                  onChange={(e) => setEditForm({ ...editForm, work_type_id: e.target.value })}
                  options={[
                    { label: 'None', value: '' },
                    ...workTypes.filter((w: any) => w.is_active).map((w: any) => ({
                      label: w.name,
                      value: w.id,
                    })),
                  ]}
                />
              </Field>
            </div>
          )}

          {editForm.entry_type === 'mileage' && (
            <Field label="Miles" required>
              <Input
                type="number"
                min="0.1"
                step="0.1"
                value={editForm.miles}
                onChange={(e) => setEditForm({ ...editForm, miles: e.target.value })}
                required
              />
            </Field>
          )}

          {editForm.entry_type === 'one_off' && (
            <Field label="Amount (ex VAT)" required>
              <Input
                type="number"
                min="0.01"
                step="0.01"
                value={editForm.amount_ex_vat}
                onChange={(e) => setEditForm({ ...editForm, amount_ex_vat: e.target.value })}
                required
              />
            </Field>
          )}

          <Field label="Description">
            <Input
              value={editForm.description}
              onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
            />
          </Field>
          <Field label="Internal Notes">
            <Textarea
              value={editForm.internal_notes}
              onChange={(e) => setEditForm({ ...editForm, internal_notes: e.target.value })}
              rows={2}
            />
          </Field>
          <Checkbox
            label="Billable"
            checked={editForm.billable}
            onChange={(checked) => setEditForm({ ...editForm, billable: checked })}
          />
        </form>
      </Modal>
      <ConfirmDialog
        open={!!deleteId}
        onClose={() => setDeleteId(null)}
        onConfirm={handleDelete}
        title="Delete Entry"
        message={
          deleteEntryTarget?.invoice?.invoice_number
            ? `Delete this entry and revise linked invoice ${deleteEntryTarget.invoice.invoice_number}? This cannot be undone.`
            : 'Delete this entry? This cannot be undone.'
        }
        confirmLabel="Delete"
        tone="danger"
      />
    </PageLayout>
  )
}
