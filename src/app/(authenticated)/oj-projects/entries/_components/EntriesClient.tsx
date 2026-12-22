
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
  Input,
  Empty,
  RowActions,
  toast,
} from '@/ds'
import { Icon } from '@/ds/icons'
import { usePermissions } from '@/contexts/PermissionContext'
import { getEntries } from '@/app/actions/oj-projects/entries'
import { EntryDeleteDialog, EntryFormModal, isEntryEditable } from '../../_components/EntryFormModal'
import type { OJClientSummary } from '@/app/actions/oj-projects/clients'
import { formatDateDdMmmmYyyy } from '@/lib/dateUtils'
import { DEFAULT_MILEAGE_RATE, resolveRate } from '@/lib/oj-projects/rates'
import { ojProjectsLayout } from '../../_shared/nav'
import { ojBillable, ojEntryStatus, ojEntryType } from '../../_shared/status-ui'

/** This tab's page chrome: the same title, subtitle and tabs in every state. */
const LAYOUT = ojProjectsLayout('entries')

function formatCurrency(value: number): string {
  return `£${value.toFixed(2)}`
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

  // One form for new and edited entries; the key reseeds it per opening.
  const [formEntry, setFormEntry] = useState<any | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const [lastCreateVendorId, setLastCreateVendorId] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null)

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
    setFormEntry(entry)
    setFormKey((key) => key + 1)
    setFormOpen(true)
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

  function openCreate(): void {
    setFormEntry(null)
    setFormKey((key) => key + 1)
    setFormOpen(true)
  }

  async function handleSaved(result: { vendorId: string; message: string }): Promise<void> {
    toast.success(result.message)
    setFormOpen(false)
    if (formEntry) {
      await reload(entryPage)
    } else {
      setClientFilter(result.vendorId)
      setProjectFilter('all')
      setLastCreateVendorId(result.vendorId)
      await reload(1)
    }
    router.refresh()
  }

  async function handleDeleted(message: string): Promise<void> {
    toast.success(message)
    setDeleteTarget(null)
    await reload(entryPage)
    router.refresh()
  }

  function entryAmount(entry: any): number {
    if (entry.entry_type === 'time') {
      return (Number(entry.duration_minutes_rounded || 0) / 60) * Number(entry.hourly_rate_ex_vat_snapshot || 0)
    } else if (entry.entry_type === 'mileage') {
      return Number(entry.miles || 0) * resolveRate(entry.mileage_rate_snapshot, DEFAULT_MILEAGE_RATE)
    }
    return Number(entry.amount_ex_vat_snapshot || 0)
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
                              onSelect: () => setDeleteTarget(entry),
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

      <EntryFormModal
        key={formKey}
        open={formOpen}
        onClose={() => setFormOpen(false)}
        entry={formEntry}
        defaultVendorId={(clientFilter === 'all' ? '' : clientFilter) || lastCreateVendorId}
        vendors={vendors}
        projects={projects}
        workTypes={workTypes}
        formId={formEntry ? 'oj-entry-edit-form' : 'oj-entry-create-form'}
        onVendorChange={setLastCreateVendorId}
        onSaved={handleSaved}
      />

      <EntryDeleteDialog entry={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={handleDeleted} />
    </PageLayout>
  )
}
