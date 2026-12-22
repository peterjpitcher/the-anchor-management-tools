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
  Select,
  Segmented,
  RowActions,
  toast,
} from '@/ds'
import { RevenueChart } from '@/ds/composites/Chart'
import { Icon } from '@/ds/icons'
import { usePermissions } from '@/contexts/PermissionContext'
import { EntryDeleteDialog, EntryFormModal, isEntryEditable } from './EntryFormModal'
import type { OJClientOption } from '@/app/actions/oj-projects/clients'
import { formatDateDdMmmmYyyy, getTodayIsoDate } from '@/lib/dateUtils'
import {
  DEFAULT_WORK_HISTORY_DAYS,
  WORK_HISTORY_RANGES,
  getWorkHistoryRange,
  type WorkHistoryBucket,
  type WorkHistoryRangeDays,
} from '@/lib/oj-projects/date-ranges'
import { getEntryDatePeriod } from '@/lib/oj-projects/retainers'
import { DEFAULT_MILEAGE_RATE, resolveRate } from '@/lib/oj-projects/rates'
import { clearPendingNavigation, rememberPendingNavigation } from '@/lib/navigation-recovery'
import { ojProjectsLayout } from '../_shared/nav'
import { ojBillable, ojBudgetTone, ojEntryStatus, ojEntryType, ojProjectStatus } from '../_shared/status-ui'

/** This tab's page chrome: the same title, subtitle and tabs in every state. */
const LAYOUT = ojProjectsLayout('overview')

function formatCurrency(value: number): string {
  return `£${value.toFixed(2)}`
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
  // One form for new and edited entries; the key reseeds it per opening.
  const [formEntry, setFormEntry] = useState<any | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null)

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

  function openCreate(): void {
    setFormEntry(null)
    setFormKey((key) => key + 1)
    setFormOpen(true)
  }

  function openEdit(entry: any): void {
    if (!isEntryEditable(entry)) {
      toast.error('Only unbilled or unpaid invoiced entries can be edited')
      return
    }
    setFormEntry(entry)
    setFormKey((key) => key + 1)
    setFormOpen(true)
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

  function handleSaved(result: { vendorId: string; message: string }): void {
    const hiddenByFilter = !formEntry && selectedVendorId && selectedVendorId !== result.vendorId
    toast.success(hiddenByFilter ? 'Entry created. It is hidden by the current client filter.' : result.message)
    if (!formEntry) setLastCreateVendorId(result.vendorId)
    setFormOpen(false)
    reload()
  }

  function handleDeleted(message: string): void {
    toast.success(message)
    setDeleteTarget(null)
    reload()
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
                            onSelect: () => setDeleteTarget(entry),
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
                              onSelect: () => setDeleteTarget(entry),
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

      <EntryFormModal
        key={formKey}
        open={formOpen}
        onClose={() => setFormOpen(false)}
        entry={formEntry}
        defaultVendorId={selectedVendorId || lastCreateVendorId}
        vendors={vendors}
        projects={projects}
        workTypes={workTypes}
        formId={formEntry ? 'oj-overview-entry-edit-form' : 'oj-overview-entry-create-form'}
        onVendorChange={setLastCreateVendorId}
        onSaved={handleSaved}
      />

      <EntryDeleteDialog entry={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={handleDeleted} />
    </PageLayout>
  )
}
