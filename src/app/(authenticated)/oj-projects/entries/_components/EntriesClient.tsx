
'use client'

import { useMemo, useState, useCallback, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  Alert,
  Card,
  PageLayout,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TablePagination,
  Badge,
  Button,
  SearchInput,
  Select,
  Modal,
  Field,
  Input,
  Textarea,
  Empty,
  ConfirmDialog,
  RowActions,
  Checkbox,
  Segmented,
  toast,
} from '@/ds'
import { Icon } from '@/ds/icons'
import { usePermissions } from '@/contexts/PermissionContext'
import { getEntries, updateEntry, deleteEntry, createTimeEntry, createMileageEntry, createOneOffCharge } from '@/app/actions/oj-projects/entries'
import type { OJClientSummary } from '@/app/actions/oj-projects/clients'
import { formatDateDdMmmmYyyy, getTodayIsoDate } from '@/lib/dateUtils'
import { isProjectSelectableForEntryDate } from '@/lib/oj-projects/retainers'
import { DEFAULT_HOURLY_RATE_EX_VAT, DEFAULT_MILEAGE_RATE, resolveRate } from '@/lib/oj-projects/rates'
import { invoiceStatusLabel } from '@/lib/invoices/status-ui'
import { ojProjectsLayout } from '../../_shared/nav'
import { ojBillable, ojEntryStatus, ojEntryType } from '../../_shared/status-ui'

/** This tab's page chrome: the same title, subtitle and tabs in every state. */
const LAYOUT = ojProjectsLayout('entries')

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

interface EntriesClientProps {
  initialEntries: any[]
  projects: any[]
  workTypes: any[]
  clients: OJClientSummary[]
  initialTotal: number
  initialPage: number
  pageSize: number
  /** Set when a load failed, so the page says so rather than showing an empty list. */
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

export function EntriesClient({
  initialEntries,
  projects,
  workTypes,
  clients,
  initialTotal,
  initialPage,
  pageSize,
  loadError,
}: EntriesClientProps): React.ReactElement {
  const router = useRouter()
  const { hasPermission } = usePermissions()
  const canCreate = hasPermission('oj_projects', 'create')
  const canEdit = hasPermission('oj_projects', 'edit')
  const canDelete = hasPermission('oj_projects', 'delete')

  const [entries, setEntries] = useState(initialEntries)
  const [entryPage, setEntryPage] = useState(initialPage)
  const [entriesTotal, setEntriesTotal] = useState(initialTotal)
  const [loadingPage, setLoadingPage] = useState(false)
  const [search, setSearch] = useState('')
  const [clientFilter, setClientFilter] = useState('all')
  const [projectFilter, setProjectFilter] = useState('all')
  const [invoiceFilter, setInvoiceFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState('all')
  const [billingFilter, setBillingFilter] = useState('all')
  const hasMountedFilters = useRef(false)
  const requestSequence = useRef(0)

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false)
  const [createType, setCreateType] = useState<'time' | 'mileage' | 'one_off'>('time')
  const [lastCreateVendorId, setLastCreateVendorId] = useState('')
  const [createForm, setCreateForm] = useState(createBlankEntryForm)

  // Edit modal state
  const [editOpen, setEditOpen] = useState(false)
  const [saving, setSaving] = useState(false)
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

  // Delete confirm state
  const [deleteId, setDeleteId] = useState<string | null>(null)

  const reload = useCallback(async (page: number) => {
    const requestId = ++requestSequence.current
    setLoadingPage(true)
    try {
      const res = await getEntries({
        page,
        pageSize,
        search: search.trim() || undefined,
        vendorId: clientFilter === 'all' ? undefined : clientFilter,
        projectId: projectFilter === 'all' ? undefined : projectFilter,
        invoiceSearch: invoiceFilter.trim() || undefined,
        status: statusFilter,
        entryType: typeFilter,
        billing: billingFilter,
      })
      if (requestId !== requestSequence.current) return
      if (res.error) {
        toast.error(res.error)
        return
      }
      if (res.entries) setEntries(res.entries)
      if (typeof res.total === 'number') setEntriesTotal(res.total)
      if (typeof res.page === 'number') setEntryPage(res.page)
    } catch {
      // The list already on screen stays; a failed refresh must not become an unhandled rejection.
    } finally {
      if (requestId === requestSequence.current) setLoadingPage(false)
    }
  }, [billingFilter, clientFilter, invoiceFilter, pageSize, projectFilter, search, statusFilter, typeFilter])

  useEffect(() => {
    if (!hasMountedFilters.current) {
      hasMountedFilters.current = true
      return
    }

    const timer = window.setTimeout(() => {
      void reload(1)
    }, search.trim() || invoiceFilter.trim() ? 300 : 0)

    return () => window.clearTimeout(timer)
  }, [reload, search, invoiceFilter])

  async function goToEntriesPage(page: number): Promise<void> {
    await reload(page)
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
      await reload(entryPage)
      router.refresh()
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
      if (res.error) throw new Error(res.error)
      const invoiceRevision = 'invoiceRevision' in res ? res.invoiceRevision : undefined
      toast.success(
        invoiceRevision
          ? invoiceRevision.mode === 'replacement'
            ? `Entry deleted; ${invoiceRevision.voided_invoice_number} voided and draft ${invoiceRevision.invoice_number} created`
            : `Entry deleted; ${invoiceRevision.invoice_number} recalculated`
          : 'Entry deleted'
      )
      setDeleteId(null)
      await reload(entryPage)
      router.refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete entry')
    }
  }

  const vendors = useMemo(() => {
    const map = new Map<string, string>()
    clients.forEach((client) => map.set(client.id, client.name))
    projects.forEach((p: any) => {
      if (p.vendor?.id && p.vendor?.name) map.set(p.vendor.id, p.vendor.name)
    })
    entries.forEach((entry: any) => {
      if (entry.vendor?.id && entry.vendor?.name) map.set(entry.vendor.id, entry.vendor.name)
    })
    return Array.from(map, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [clients, entries, projects])

  const filterProjectOptions = useMemo(() => {
    const projectMap = new Map<string, any>()
    projects.forEach((project: any) => projectMap.set(project.id, project))
    entries.forEach((entry: any) => {
      if (entry.project_id && entry.project && !projectMap.has(entry.project_id)) {
        projectMap.set(entry.project_id, {
          ...entry.project,
          id: entry.project_id,
          vendor_id: entry.vendor_id,
        })
      }
    })
    return Array.from(projectMap.values())
      .filter((project: any) => clientFilter === 'all' || project.vendor_id === clientFilter)
      .sort((a: any, b: any) => String(a.project_name || '').localeCompare(String(b.project_name || '')))
  }, [clientFilter, entries, projects])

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

  function openCreate(): void {
    const filterVendorId = clientFilter === 'all' ? '' : clientFilter
    setCreateForm(createBlankEntryForm(filterVendorId || lastCreateVendorId))
    setCreateType('time')
    setCreateOpen(true)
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
      toast.success('Entry created')
      setClientFilter(submittedVendorId)
      setProjectFilter('all')
      setLastCreateVendorId(submittedVendorId)
      setCreateForm(createBlankEntryForm(submittedVendorId))
      setCreateOpen(false)
      await reload(1)
      router.refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create entry')
    } finally {
      setSaving(false)
    }
  }

  function entryAmount(entry: any): number {
    if (entry.entry_type === 'time') {
      return (Number(entry.duration_minutes_rounded || 0) / 60) * Number(entry.hourly_rate_ex_vat_snapshot || 0)
    } else if (entry.entry_type === 'mileage') {
      return Number(entry.miles || 0) * resolveRate(entry.mileage_rate_snapshot, DEFAULT_MILEAGE_RATE)
    }
    return Number(entry.amount_ex_vat_snapshot || 0)
  }

  function isEntryEditable(entry: any): boolean {
    if (entry.status === 'unbilled') return true
    if (!['billed', 'billing_pending'].includes(String(entry.status))) return false
    if (!entry.invoice_id || !entry.invoice) return false
    const invoiceStatus = String(entry.invoice.status || '')
    if (['paid', 'partially_paid', 'void', 'written_off'].includes(invoiceStatus)) return false
    return true
  }

  const statusOptions = [
    { label: 'All Statuses', value: 'all' },
    { label: 'Unbilled', value: 'unbilled' },
    { label: 'Billing Pending', value: 'billing_pending' },
    { label: 'Billed', value: 'billed' },
    { label: 'Paid', value: 'paid' },
  ]

  const typeOptions = [
    { label: 'All Types', value: 'all' },
    { label: 'Time', value: 'time' },
    { label: 'Mileage', value: 'mileage' },
    { label: 'One-off', value: 'one_off' },
  ]

  const billingOptions = [
    { label: 'All Billing', value: 'all' },
    { label: 'Billable', value: 'billable' },
    { label: 'Non-billable', value: 'non_billable' },
  ]

  const vendorProjectOptions = addableProjects.filter((p) =>
    projectMatchesEntryContext(p, editForm.vendor_id, editForm.entry_date),
  )
  const deleteEntryTarget = deleteId ? entries.find((entry) => entry.id === deleteId) : null
  const totalPages = Math.max(1, Math.ceil(entriesTotal / pageSize))

  if (loadError) {
    return (
      <PageLayout {...LAYOUT}>
        <Alert tone="danger" title="Could not load entries">
          {loadError}
        </Alert>
      </PageLayout>
    )
  }

  return (
    <PageLayout
      {...LAYOUT}
      headerActions={
        canCreate ? (
          <Button
            variant="primary"
            size="sm"
            icon={<Icon name="plus" size={16} />}
            onClick={openCreate}
          >
            New Entry
          </Button>
        ) : undefined
      }
    >
      {/* Filters, directly above the list they filter */}
      <div className="flex flex-wrap items-end gap-3">
        <SearchInput
          value={search}
          onChange={setSearch}
          placeholder="Search descriptions..."
          aria-label="Search descriptions"
          className="min-w-[220px] flex-1 sm:max-w-xs"
        />
        <Select
          aria-label="Client"
          value={clientFilter}
          onChange={(e) => {
            const vendorId = e.target.value
            setClientFilter(vendorId)
            setLastCreateVendorId(vendorId === 'all' ? '' : vendorId)
            setProjectFilter('all')
          }}
          options={[
            { label: 'All clients', value: 'all' },
            ...vendors.map((v) => ({ label: v.name, value: v.id })),
          ]}
          className="w-44"
        />
        <Select
          aria-label="Project"
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
          options={[
            { label: 'All projects', value: 'all' },
            ...filterProjectOptions.map((p: any) => ({
              label: p.project_code ? `${p.project_code} - ${p.project_name}` : p.project_name || 'Unknown project',
              value: p.id,
            })),
          ]}
          className="w-52"
        />
        <Input
          aria-label="Invoice number"
          value={invoiceFilter}
          onChange={(e) => setInvoiceFilter(e.target.value)}
          placeholder="Invoice no."
          className="w-36"
        />
        <Select
          aria-label="Status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          options={statusOptions}
          className="w-36"
        />
        <Select
          aria-label="Type"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          options={typeOptions}
          className="w-32"
        />
        <Select
          aria-label="Billing"
          value={billingFilter}
          onChange={(e) => setBillingFilter(e.target.value)}
          options={billingOptions}
          className="w-36"
        />
      </div>

      <Card padding="none">
        {entries.length === 0 ? (
          search.trim() ||
          invoiceFilter.trim() ||
          [clientFilter, projectFilter, statusFilter, typeFilter, billingFilter].some((value) => value !== 'all') ? (
            <Empty size="sm" title="No entries match these filters" description="Clear a filter or the search to see more entries." />
          ) : (
            <Empty size="sm" title="No entries yet" description="Time, mileage and one-off entries show here once logged." />
          )
        ) : (
          <>
            {/* While another page loads, the current rows stay and dim. */}
            <div aria-busy={loadingPage} className={loadingPage ? 'opacity-60' : undefined}>
              {/* Mobile card list */}
              <div className="divide-y divide-border px-pad-card py-3 md:hidden">
                {entries.map((entry) => {
                  const cardBillable = isEntryBillable(entry)
                  let cardValue = ''
                  if (entry.entry_type === 'time') {
                    cardValue = `${(Number(entry.duration_minutes_rounded || 0) / 60).toFixed(1)}h`
                  } else if (entry.entry_type === 'mileage') {
                    cardValue = `${entry.miles} mi`
                  }

                  return (
                    <div key={entry.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-medium text-text">{entry.project?.project_name || 'Unknown'}</p>
                          <p className="text-xs text-text-muted">
                            {entry.vendor?.name || 'Unknown'} &middot; {formatDateDdMmmmYyyy(entry.entry_date)}
                            {entry.project?.project_code ? ` · ${entry.project.project_code}` : ''}
                          </p>
                        </div>
                        <Badge tone={ojEntryType(entry.entry_type).tone}>{ojEntryType(entry.entry_type).label}</Badge>
                      </div>
                      {entry.description && (
                        <p className="text-sm text-text-muted [overflow-wrap:anywhere]">{entry.description}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                        {cardValue && <span className="text-text-muted">{cardValue}</span>}
                        <span className="font-medium">{formatCurrency(entryAmount(entry))}</span>
                        <Badge tone={ojBillable(cardBillable).tone}>{ojBillable(cardBillable).label}</Badge>
                        <Badge tone={ojEntryStatus(entry.status).tone}>{ojEntryStatus(entry.status).label}</Badge>
                        {entry.invoice?.invoice_number && (
                          <Link href={`/invoices/${entry.invoice.id}`} className="touch-target inline-flex items-center text-xs text-primary hover:underline">
                            {entry.invoice.invoice_number}
                          </Link>
                        )}
                      </div>
                      {isEntryEditable(entry) && (
                        <RowActions
                          actions={[
                            canEdit && {
                              key: 'edit',
                              label: entry.status === 'unbilled' ? 'Edit' : 'Edit and revise invoice',
                              icon: <Icon name="edit" size={16} />,
                              onSelect: () => openEdit(entry),
                            },
                            canDelete && {
                              key: 'delete',
                              label: entry.status === 'unbilled' ? 'Delete' : 'Delete and revise invoice',
                              icon: <Icon name="trash" size={16} />,
                              tone: 'danger',
                              onSelect: () => setDeleteId(entry.id),
                            },
                          ]}
                        />
                      )}
                    </div>
                  )
                })}
              </div>

              {/* Desktop table */}
              <Table className="hidden md:block">
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Client</TableHead>
                    <TableHead>Project</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Duration/Qty</TableHead>
                    <TableHead>Amount</TableHead>
                    <TableHead>Billing</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-20">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((entry) => {
                    const billable = isEntryBillable(entry)

                    return (
                      <TableRow key={entry.id}>
                        <TableCell>{formatDateDdMmmmYyyy(entry.entry_date)}</TableCell>
                        <TableCell>{entry.vendor?.name || 'Unknown'}</TableCell>
                        <TableCell>
                          <div>
                            <span className="font-medium">{entry.project?.project_name || 'Unknown'}</span>
                            {entry.project?.project_code && (
                              <span className="block text-xs text-text-muted">{entry.project.project_code}</span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-[320px] whitespace-normal break-words text-text-muted">
                          {entry.description || '-'}
                        </TableCell>
                        <TableCell>
                          <Badge tone={ojEntryType(entry.entry_type).tone}>{ojEntryType(entry.entry_type).label}</Badge>
                        </TableCell>
                        <TableCell>
                          {entry.entry_type === 'time'
                            ? `${(Number(entry.duration_minutes_rounded || 0) / 60).toFixed(1)}h`
                            : entry.entry_type === 'mileage'
                              ? `${entry.miles} mi`
                              : '-'}
                        </TableCell>
                        <TableCell className="font-medium">
                          {formatCurrency(entryAmount(entry))}
                        </TableCell>
                        <TableCell>
                          <Badge tone={ojBillable(billable).tone}>{ojBillable(billable).label}</Badge>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            <Badge tone={ojEntryStatus(entry.status).tone}>{ojEntryStatus(entry.status).label}</Badge>
                            {entry.invoice?.invoice_number && (
                              <Link
                                href={`/invoices/${entry.invoice.id}`}
                                className="touch-target inline-flex items-center text-xs text-primary hover:underline"
                              >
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
                                  label: entry.status === 'unbilled' ? 'Edit' : 'Edit and revise invoice',
                                  icon: <Icon name="edit" size={16} />,
                                  onSelect: () => openEdit(entry),
                                },
                                canDelete && {
                                  key: 'delete',
                                  label: entry.status === 'unbilled' ? 'Delete' : 'Delete and revise invoice',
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
            </div>
            {entriesTotal > pageSize && (
              <TablePagination
                page={entryPage}
                totalPages={totalPages}
                pageSize={pageSize}
                totalItems={entriesTotal}
                onPageChange={(page) => {
                  void goToEntriesPage(page)
                }}
              />
            )}
          </>
        )}
      </Card>

      {/* Create Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="New Entry"
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="oj-entry-create-form" variant="primary" loading={saving}>
              Create Entry
            </Button>
          </>
        }
      >
        <form id="oj-entry-create-form" onSubmit={handleCreateSubmit} className="flex flex-col gap-4">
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

      {/* Edit Modal */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="Edit Entry"
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setEditOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="oj-entry-edit-form" variant="primary" loading={saving}>
              {editForm.linked_invoice_number
                ? editForm.linked_invoice_status === 'draft'
                  ? 'Save and Recalculate Draft'
                  : 'Save and Create Replacement Draft'
                : 'Save Changes'}
            </Button>
          </>
        }
      >
        <form id="oj-entry-edit-form" onSubmit={handleEditSubmit} className="flex flex-col gap-4">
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
                  ...vendorProjectOptions.map((p) => ({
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
                    ...workTypes.filter((w) => w.is_active).map((w) => ({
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

      {/* Delete Confirmation */}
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
