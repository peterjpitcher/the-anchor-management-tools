'use client'

import { useEffect, useMemo, useState, useCallback } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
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
  Badge,
  Button,
  SearchInput,
  Select,
  Modal,
  Field,
  Input,
  Textarea,
  ProgressBar,
  Empty,
  ConfirmDialog,
  RowActions,
  toast,
} from '@/ds'
import { Icon } from '@/ds/icons'
import { usePermissions } from '@/contexts/PermissionContext'
import {
  getProjects,
  createProject,
  updateProject,
  deleteProject,
} from '@/app/actions/oj-projects/projects'
import type { OJClientSummary } from '@/app/actions/oj-projects/clients'
import { formatDateDdMmmmYyyy } from '@/lib/dateUtils'
import { ojProjectsLayout } from '../../_shared/nav'
import { ojBudgetTone, ojProjectStatus } from '../../_shared/status-ui'

/** This tab's page chrome: the same title, subtitle and tabs in every state. */
const LAYOUT = ojProjectsLayout('projects')

function formatCurrency(value: number): string {
  return `£${value.toFixed(2)}`
}

type ProjectForm = {
  id?: string
  vendor_id: string
  project_name: string
  brief: string
  internal_notes: string
  deadline: string
  budget_ex_vat: string
  budget_hours: string
  status: string
}

const emptyForm: ProjectForm = {
  vendor_id: '',
  project_name: '',
  brief: '',
  internal_notes: '',
  deadline: '',
  budget_ex_vat: '',
  budget_hours: '',
  status: 'active',
}

interface ProjectsClientProps {
  initialProjects: any[]
  clients: OJClientSummary[]
  /** Set when the projects or clients failed to load, so the page says so. */
  loadError?: string
}

export function ProjectsClient({ initialProjects, clients, loadError }: ProjectsClientProps): React.ReactElement {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { hasPermission } = usePermissions()
  const canCreate = hasPermission('oj_projects', 'create')
  const canEdit = hasPermission('oj_projects', 'edit')
  const canDelete = hasPermission('oj_projects', 'delete')

  const [projects, setProjects] = useState(initialProjects)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('active')
  const [modalOpen, setModalOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState<ProjectForm>(emptyForm)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [handledEditId, setHandledEditId] = useState<string | null>(null)

  const isEditing = !!form.id

  const clientOptions = useMemo(() => {
    const map = new Map<string, string>()
    clients.forEach((client) => map.set(client.id, client.name))
    projects.forEach((project) => {
      if (project.vendor?.id && project.vendor?.name) map.set(project.vendor.id, project.vendor.name)
    })
    return Array.from(map, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [clients, projects])

  const filtered = useMemo(() => {
    let list = projects
    if (statusFilter && statusFilter !== 'all') {
      list = list.filter((p) => p.status === statusFilter)
    }
    if (search.trim()) {
      const q = search.toLowerCase()
      list = list.filter(
        (p) =>
          p.project_name?.toLowerCase().includes(q) ||
          p.project_code?.toLowerCase().includes(q) ||
          p.vendor?.name?.toLowerCase().includes(q),
      )
    }
    return list
  }, [projects, search, statusFilter])

  // Archived projects are not loaded until someone asks to see them.
  const includeArchived = statusFilter === 'archived' || statusFilter === 'all'

  const reload = useCallback(async () => {
    const res = await getProjects({ status: 'all', withDetails: true, includeArchived })
    if (res.error) toast.error(res.error)
    if (res.projects) setProjects(res.projects)
  }, [includeArchived])

  useEffect(() => {
    if (includeArchived) void reload()
  }, [includeArchived, reload])

  useEffect(() => {
    const editId = searchParams.get('edit')
    if (!editId || editId === handledEditId) return
    const project = projects.find((item) => item.id === editId)
    if (!project) return
    setForm({
      id: project.id,
      vendor_id: project.vendor_id,
      project_name: project.project_name || '',
      brief: project.brief || '',
      internal_notes: project.internal_notes || '',
      deadline: project.deadline || '',
      budget_ex_vat: project.budget_ex_vat != null ? String(project.budget_ex_vat) : '',
      budget_hours: project.budget_hours != null ? String(project.budget_hours) : '',
      status: project.status || 'active',
    })
    setModalOpen(true)
    setHandledEditId(editId)
  }, [handledEditId, projects, searchParams])

  function openCreate(): void {
    setForm(emptyForm)
    setModalOpen(true)
  }

  function openEdit(project: any): void {
    setForm({
      id: project.id,
      vendor_id: project.vendor_id,
      project_name: project.project_name || '',
      brief: project.brief || '',
      internal_notes: project.internal_notes || '',
      deadline: project.deadline || '',
      budget_ex_vat: project.budget_ex_vat != null ? String(project.budget_ex_vat) : '',
      budget_hours: project.budget_hours != null ? String(project.budget_hours) : '',
      status: project.status || 'active',
    })
    setModalOpen(true)
  }

  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    setSaving(true)
    try {
      const fd = new FormData()
      fd.append('vendor_id', form.vendor_id)
      fd.append('project_name', form.project_name)
      fd.append('brief', form.brief)
      fd.append('internal_notes', form.internal_notes)
      fd.append('deadline', form.deadline)
      fd.append('budget_ex_vat', form.budget_ex_vat)
      fd.append('budget_hours', form.budget_hours)
      fd.append('status', form.status)
      if (form.id) fd.append('id', form.id)

      const res = form.id ? await updateProject(fd) : await createProject(fd)
      if (res.error) throw new Error(res.error)
      toast.success(form.id ? 'Project updated' : 'Project created')
      setModalOpen(false)
      await reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save project')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(): Promise<void> {
    if (!deleteId) return
    try {
      const fd = new FormData()
      fd.append('id', deleteId)
      const res = await deleteProject(fd)
      if (res.error) throw new Error(res.error)
      toast.success('Project deleted')
      setDeleteId(null)
      await reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete project')
    }
  }

  const statusOptions = [
    { label: 'All', value: 'all' },
    { label: 'Active', value: 'active' },
    { label: 'Paused', value: 'paused' },
    { label: 'Completed', value: 'completed' },
    { label: 'Archived', value: 'archived' },
  ]

  if (loadError) {
    return (
      <PageLayout {...LAYOUT}>
        <Alert tone="danger" title="Could not load projects">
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
          <Button variant="primary" onClick={openCreate} icon={<Icon name="plus" size={16} />} size="sm">
            New Project
          </Button>
        ) : undefined
      }
    >
      {/* Filters, directly above the list they filter */}
      <div className="flex flex-wrap items-end gap-3">
        <SearchInput
          value={search}
          onChange={setSearch}
          placeholder="Search projects..."
          aria-label="Search projects"
          className="min-w-[220px] flex-1 sm:max-w-xs"
        />
        <Select
          aria-label="Status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          options={statusOptions}
          className="w-36"
        />
      </div>

      <Card padding="none">
        {filtered.length === 0 ? (
          projects.length > 0 ? (
            <Empty size="sm" title="No projects match these filters" description="Clear the search or pick another status to see more projects." />
          ) : (
            <Empty size="sm" title="No projects yet" description="Projects you create show here." />
          )
        ) : (
          <>
            <div className="divide-y divide-border px-pad-card py-3 md:hidden">
              {filtered.map((project) => {
                const budgetHours = Number(project.budget_hours || 0)
                const usedHours = Number(project.total_hours_used || 0)
                const budgetMoney = Number(project.budget_ex_vat || 0)
                const spentMoney = Number(project.total_spend_ex_vat || 0)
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
                        <p className="text-xs text-text-muted">
                          {project.project_code} &middot; {project.vendor?.name || 'Unknown'}
                        </p>
                      </div>
                      <RowActions
                        actions={[
                          canEdit && {
                            key: 'edit',
                            label: 'Edit',
                            icon: <Icon name="edit" size={16} />,
                            onSelect: () => openEdit(project),
                          },
                          canDelete && {
                            key: 'delete',
                            label: 'Delete',
                            icon: <Icon name="trash" size={16} />,
                            tone: 'danger',
                            onSelect: () => setDeleteId(project.id),
                          },
                        ]}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <Badge tone={ojProjectStatus(project.status).tone}>{ojProjectStatus(project.status).label}</Badge>
                      <span className="text-text-muted">{usedHours.toFixed(1)}h logged</span>
                      <span className="text-text-muted">
                        Updated {project.updated_at ? formatDateDdMmmmYyyy(project.updated_at) : '-'}
                      </span>
                    </div>
                    {hasBudget ? (
                      <div className="flex flex-col gap-1">
                        <ProgressBar value={progress} tone={ojBudgetTone(progress)} />
                        <span className="text-xs text-text-muted">
                          {budgetHours > 0 && budgetMoney === 0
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
                <TableHead>Project Name</TableHead>
                <TableHead>Client</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Budget</TableHead>
                <TableHead>Hours Logged</TableHead>
                <TableHead>Last Entry</TableHead>
                <TableHead className="w-20">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((project) => {
                const budgetHours = Number(project.budget_hours || 0)
                const usedHours = Number(project.total_hours_used || 0)
                const budgetMoney = Number(project.budget_ex_vat || 0)
                const spentMoney = Number(project.total_spend_ex_vat || 0)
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
                    <TableCell>
                      <div>
                        <span className="font-medium">{project.project_name}</span>
                        <span className="block text-xs text-text-muted">{project.project_code}</span>
                      </div>
                    </TableCell>
                    <TableCell>{project.vendor?.name || 'Unknown'}</TableCell>
                    <TableCell>
                      <Badge tone={ojProjectStatus(project.status).tone}>{ojProjectStatus(project.status).label}</Badge>
                    </TableCell>
                    <TableCell>
                      {hasBudget ? (
                        <div className="flex flex-col gap-1 min-w-[160px]">
                          <ProgressBar
                            value={progress}
                            tone={ojBudgetTone(progress)}
                          />
                          <span className="text-xs text-text-muted">
                            {budgetHours > 0 && budgetMoney === 0
                              ? `${usedHours.toFixed(1)}h / ${budgetHours.toFixed(1)}h`
                              : `${formatCurrency(spentMoney)} / ${formatCurrency(budgetMoney)}`}
                          </span>
                        </div>
                      ) : (
                        <span className="text-xs text-text-muted italic">No budget</span>
                      )}
                    </TableCell>
                    <TableCell>{usedHours.toFixed(1)}h</TableCell>
                    <TableCell className="text-text-muted">
                      {project.updated_at ? formatDateDdMmmmYyyy(project.updated_at) : '-'}
                    </TableCell>
                    <TableCell>
                      <RowActions
                        actions={[
                          canEdit && {
                            key: 'edit',
                            label: 'Edit',
                            icon: <Icon name="edit" size={16} />,
                            onSelect: () => openEdit(project),
                          },
                          canDelete && {
                            key: 'delete',
                            label: 'Delete',
                            icon: <Icon name="trash" size={16} />,
                            tone: 'danger',
                            onSelect: () => setDeleteId(project.id),
                          },
                        ]}
                      />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
            </Table>
          </>
        )}
      </Card>

      {/* Create/Edit Modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={isEditing ? 'Edit Project' : 'New Project'}
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="oj-project-form" variant="primary" loading={saving}>
              {isEditing ? 'Save Changes' : 'Create Project'}
            </Button>
          </>
        }
      >
        <form id="oj-project-form" onSubmit={handleSubmit} className="flex flex-col gap-4">
          <Field label="Project Name" required>
            <Input
              value={form.project_name}
              onChange={(e) => setForm({ ...form, project_name: e.target.value })}
              placeholder="e.g. Website Redesign"
              required
            />
          </Field>
          <Field label="Client" required>
            <Select
              value={form.vendor_id}
              onChange={(e) => setForm({ ...form, vendor_id: e.target.value })}
              required
              options={[
                { label: 'Select client...', value: '' },
                ...clientOptions.map((client) => ({ label: client.name, value: client.id })),
              ]}
            />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Status">
              <Select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
                options={[
                  { label: 'Active', value: 'active' },
                  { label: 'Paused', value: 'paused' },
                  { label: 'Completed', value: 'completed' },
                  { label: 'Archived', value: 'archived' },
                ]}
              />
            </Field>
            <Field label="Deadline">
              <Input
                type="date"
                value={form.deadline}
                onChange={(e) => setForm({ ...form, deadline: e.target.value })}
              />
            </Field>
            <Field label="Budget (ex VAT)">
              <Input
                type="number"
                min="0"
                step="0.01"
                value={form.budget_ex_vat}
                onChange={(e) => setForm({ ...form, budget_ex_vat: e.target.value })}
                placeholder="0.00"
              />
            </Field>
            <Field label="Budget (hours)">
              <Input
                type="number"
                min="0"
                step="0.25"
                value={form.budget_hours}
                onChange={(e) => setForm({ ...form, budget_hours: e.target.value })}
                placeholder="Optional"
              />
            </Field>
          </div>
          <Field label="Brief">
            <Textarea
              value={form.brief}
              onChange={(e) => setForm({ ...form, brief: e.target.value })}
              rows={3}
              placeholder="Project overview..."
            />
          </Field>
        </form>
      </Modal>

      {/* Delete Confirmation */}
      <ConfirmDialog
        open={!!deleteId}
        onClose={() => setDeleteId(null)}
        onConfirm={handleDelete}
        title="Delete Project"
        message="Delete this project? Only a project with no entries can be deleted."
        confirmLabel="Delete"
        tone="danger"
      />
    </PageLayout>
  )
}
