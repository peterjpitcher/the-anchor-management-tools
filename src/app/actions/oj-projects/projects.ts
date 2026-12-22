'use server'

import { createClient } from '@/lib/supabase/server'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { z } from 'zod'
import { generateProjectCode } from '@/lib/oj-projects/project-codes'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { DEFAULT_HOURLY_RATE_EX_VAT, DEFAULT_MILEAGE_RATE, resolveRate } from '@/lib/oj-projects/rates'
import { mileageVatRate } from '@/lib/oj-projects/charges'

const CreateProjectSchema = z.object({
  vendor_id: z.string().uuid('Invalid vendor ID'),
  project_name: z.string().min(1, 'Project name is required').max(200),
  brief: z.string().max(5000).optional(),
  internal_notes: z.string().max(10000).optional(),
  deadline: z
    .string()
    .optional()
    .refine((value) => !value || !Number.isNaN(Date.parse(value)), 'Invalid deadline date'),
  budget_ex_vat: z.coerce.number().min(0).optional(),
  budget_hours: z.coerce.number().min(0).optional(),
  status: z.enum(['active', 'paused', 'completed', 'archived'] as const).optional(),
})

const UpdateProjectSchema = CreateProjectSchema.extend({
  id: z.string().uuid('Invalid project ID'),
})

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function getCurrentMonthBounds(): { start: string; nextStart: string } {
  const today = getTodayIsoDate()
  const year = Number(today.slice(0, 4))
  const month = Number(today.slice(5, 7))
  const nextMonth = month === 12 ? 1 : month + 1
  const nextYear = month === 12 ? year + 1 : year

  return {
    start: `${today.slice(0, 7)}-01`,
    nextStart: `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`,
  }
}

function calculateEntryAmountExVat(entry: {
  entry_type: string | null
  duration_minutes_rounded: number | null
  hourly_rate_ex_vat_snapshot: number | null
  miles: number | null
  mileage_rate_snapshot: number | null
  amount_ex_vat_snapshot: number | null
}): number {
  if (entry.entry_type === 'time') {
    return (Number(entry.duration_minutes_rounded || 0) / 60) * Number(entry.hourly_rate_ex_vat_snapshot || 0)
  }
  if (entry.entry_type === 'mileage') {
    return Number(entry.miles || 0) * resolveRate(entry.mileage_rate_snapshot, DEFAULT_MILEAGE_RATE)
  }
  if (entry.entry_type === 'one_off') {
    return Number(entry.amount_ex_vat_snapshot || 0)
  }
  return 0
}

/** The project columns every list needs. Brief and notes are long and only the edit form reads them. */
const PROJECT_LIST_COLUMNS =
  'id, vendor_id, project_code, project_name, deadline, budget_ex_vat, budget_hours, status, is_retainer, retainer_period_yyyymm, created_at, updated_at'
const PROJECT_DETAIL_COLUMNS = `${PROJECT_LIST_COLUMNS}, brief, internal_notes`

/**
 * Projects with their usage figures.
 *
 * - `status`: one status, or 'all'. With no status, only active and paused
 *   projects are returned.
 * - 'all' leaves out archived projects unless `includeArchived` is set: they
 *   are the bulk of a long-running client's history and no list needs them by
 *   default.
 * - `withDetails` adds the brief and internal notes, for the project edit form.
 */
export async function getProjects(options?: {
  vendorId?: string
  status?: string
  includeArchived?: boolean
  withDetails?: boolean
}) {
  const hasPermission = await checkUserPermission('oj_projects', 'view')
  if (!hasPermission) return { error: 'You do not have permission to view projects' }

  const supabase = await createClient()
  let query = supabase
    .from('oj_projects')
    .select(`
      ${options?.withDetails ? PROJECT_DETAIL_COLUMNS : PROJECT_LIST_COLUMNS},
      vendor:invoice_vendors(
        id,
        name
      )
    `)
    .order('created_at', { ascending: false })
    // The server's own per-request cap; OJ has a few dozen projects.
    .limit(1000)

  if (options?.vendorId) {
    query = query.eq('vendor_id', options.vendorId)
  }
  if (!options?.status) {
    query = query.in('status', ['active', 'paused'])
  } else if (options.status !== 'all') {
    query = query.eq('status', options.status)
  } else if (!options.includeArchived) {
    query = query.neq('status', 'archived')
  }

  const { data, error } = await query
  if (error) return { error: error.message }

  // Fetch stats for these projects
  const projectRows = (data || []) as unknown as Array<{ id: string } & Record<string, unknown>>
  const projectIds = projectRows.map(p => p.id)
  const statsMap = new Map<string, any>()
  const currentMonthBilledMap = new Map<string, number>()

  if (projectIds.length > 0) {
    // The two reads are independent, so run them together.
    const { start, nextStart } = getCurrentMonthBounds()
    const [statsResult, currentMonthResult] = await Promise.all([
      supabase
        .from('oj_project_stats')
        .select('project_id, total_hours_used, total_spend_ex_vat')
        .in('project_id', projectIds),
      supabase
        .from('oj_entries')
        .select(`
          project_id,
          entry_type,
          duration_minutes_rounded,
          hourly_rate_ex_vat_snapshot,
          miles,
          mileage_rate_snapshot,
          amount_ex_vat_snapshot
        `)
        .in('project_id', projectIds)
        .eq('billable', true)
        .gte('entry_date', start)
        .lt('entry_date', nextStart)
        .limit(1000),
    ])

    // A failed stats read used to be swallowed, and every project then showed
    // no hours used and no spend, which reads as fact rather than as a fault.
    if (statsResult.error) return { error: `Could not load project usage: ${statsResult.error.message}` }
    if (currentMonthResult.error) return { error: `Could not load this month's entries: ${currentMonthResult.error.message}` }

    for (const stat of statsResult.data || []) statsMap.set(stat.project_id, stat)

    for (const entry of currentMonthResult.data || []) {
      const projectId = entry.project_id
      if (!projectId) continue
      const current = currentMonthBilledMap.get(projectId) || 0
      currentMonthBilledMap.set(projectId, current + calculateEntryAmountExVat(entry))
    }
  }

  const projectsWithStats = projectRows.map(p => ({
    ...p,
    total_hours_used: statsMap.get(p.id)?.total_hours_used || 0,
    total_spend_ex_vat: statsMap.get(p.id)?.total_spend_ex_vat || 0,
    billed_this_month_ex_vat: roundMoney(currentMonthBilledMap.get(p.id) || 0),
  }))

  return { projects: projectsWithStats as any[] }
}

export async function getProject(projectId: string) {
  const hasPermission = await checkUserPermission('oj_projects', 'view')
  if (!hasPermission) return { error: 'You do not have permission to view projects' }

  const supabase = await createClient()
  const { data, error } = await supabase
    .from('oj_projects')
    .select(`
      *,
      vendor:invoice_vendors(*),
      contacts:oj_project_contacts(
        id,
        contact:invoice_vendor_contacts(*)
      )
    `)
    .eq('id', projectId)
    .single()

  if (error) return { error: error.message }
  return { project: data }
}

export async function createProject(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'create')
  if (!hasPermission) return { error: 'You do not have permission to create projects' }

  const parsed = CreateProjectSchema.safeParse({
    vendor_id: formData.get('vendor_id'),
    project_name: formData.get('project_name'),
    brief: formData.get('brief') || undefined,
    internal_notes: formData.get('internal_notes') || undefined,
    deadline: formData.get('deadline') || undefined,
    budget_ex_vat: formData.get('budget_ex_vat') || undefined,
    budget_hours: formData.get('budget_hours') || undefined,
    status: formData.get('status') || undefined,
  })
  if (!parsed.success) return { error: parsed.error.errors[0].message }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const projectCode = await generateProjectCode(supabase, parsed.data.vendor_id)

  const { data, error } = await supabase
    .from('oj_projects')
    .insert({
      vendor_id: parsed.data.vendor_id,
      project_code: projectCode,
      project_name: parsed.data.project_name,
      brief: parsed.data.brief || null,
      internal_notes: parsed.data.internal_notes || null,
      deadline: parsed.data.deadline ? parsed.data.deadline : null,
      budget_ex_vat: typeof parsed.data.budget_ex_vat === 'number' ? parsed.data.budget_ex_vat : null,
      budget_hours: typeof parsed.data.budget_hours === 'number' ? parsed.data.budget_hours : null,
      status: parsed.data.status ?? 'active',
    })
    .select('*')
    .single()

  if (error) return { error: error.message }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'create',
    resource_type: 'oj_project',
    resource_id: data.id,
    operation_status: 'success',
    new_values: { project_code: data.project_code, project_name: data.project_name, vendor_id: data.vendor_id },
  })

  return { project: data, success: true as const }
}

export async function updateProject(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'edit')
  if (!hasPermission) return { error: 'You do not have permission to edit projects' }

  const parsed = UpdateProjectSchema.safeParse({
    id: formData.get('id'),
    vendor_id: formData.get('vendor_id'),
    project_name: formData.get('project_name'),
    brief: formData.get('brief') || undefined,
    internal_notes: formData.get('internal_notes') || undefined,
    deadline: formData.get('deadline') || undefined,
    budget_ex_vat: formData.get('budget_ex_vat') || undefined,
    budget_hours: formData.get('budget_hours') || undefined,
    status: formData.get('status') || undefined,
  })
  if (!parsed.success) return { error: parsed.error.errors[0].message }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const { data, error } = await supabase
    .from('oj_projects')
    .update({
      vendor_id: parsed.data.vendor_id,
      project_name: parsed.data.project_name,
      brief: parsed.data.brief || null,
      internal_notes: parsed.data.internal_notes || null,
      deadline: parsed.data.deadline ? parsed.data.deadline : null,
      budget_ex_vat: typeof parsed.data.budget_ex_vat === 'number' ? parsed.data.budget_ex_vat : null,
      budget_hours: typeof parsed.data.budget_hours === 'number' ? parsed.data.budget_hours : null,
      status: parsed.data.status ?? 'active',
      updated_at: new Date().toISOString(),
    })
    .eq('id', parsed.data.id)
    .select('*')
    .maybeSingle()

  if (error) return { error: error.message }
  if (!data) return { error: 'Project not found' }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'update',
    resource_type: 'oj_project',
    resource_id: parsed.data.id,
    operation_status: 'success',
    new_values: { project_name: data.project_name, status: data.status },
  })

  return { project: data, success: true as const }
}

export async function deleteProject(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'delete')
  if (!hasPermission) return { error: 'You do not have permission to delete projects' }

  const projectId = String(formData.get('id') || '')
  if (!projectId) return { error: 'Project ID is required' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const { count, error: countError } = await supabase
    .from('oj_entries')
    .select('id', { count: 'exact', head: true })
    .eq('project_id', projectId)

  if (countError) return { error: countError.message }
  if ((count ?? 0) > 0) {
    return { error: 'Cannot delete a project with entries. Archive it instead.' }
  }

  const { data: deletedProject, error } = await supabase
    .from('oj_projects')
    .delete()
    .eq('id', projectId)
    .select('id')
    .maybeSingle()

  if (error) return { error: error.message }
  if (!deletedProject) return { error: 'Project not found' }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'delete',
    resource_type: 'oj_project',
    resource_id: projectId,
    operation_status: 'success',
  })

  return { success: true as const }
}

export async function getProjectPaymentHistory(projectId: string) {
  const hasPermission = await checkUserPermission('oj_projects', 'view')
  if (!hasPermission) return { error: 'You do not have permission to view projects' }

  if (!projectId) return { error: 'Project ID is required' }

  const supabase = await createClient()

  // One invoice covers a whole client: every project plus any recurring
  // charges. Reporting the invoice total here would credit this project with
  // other projects' work and the client's recurring charges, and would show the
  // same money again on every sibling project. So we apportion each invoice by
  // the value of THIS project's own entries on it.
  const { data: entries, error: entriesError } = await supabase
    .from('oj_entries')
    .select(
      'invoice_id, vendor_id, entry_type, billable, duration_minutes_rounded, hourly_rate_ex_vat_snapshot, miles, mileage_rate_snapshot, amount_ex_vat_snapshot, vat_rate_snapshot'
    )
    .eq('project_id', projectId)
    .not('invoice_id', 'is', null)

  if (entriesError) return { error: entriesError.message }

  const vendorId = (entries || []).find((e: any) => e.vendor_id)?.vendor_id
  const { data: vendorSettings } = vendorId
    ? await supabase
        .from('oj_vendor_billing_settings')
        .select('vat_rate, hourly_rate_ex_vat, mileage_rate')
        .eq('vendor_id', vendorId)
        .maybeSingle()
    : { data: null }

  const defaultVatRate = typeof vendorSettings?.vat_rate === 'number' ? vendorSettings.vat_rate : 20
  const defaultHourlyRate = typeof vendorSettings?.hourly_rate_ex_vat === 'number' ? vendorSettings.hourly_rate_ex_vat : 75
  const defaultMileageRate = typeof vendorSettings?.mileage_rate === 'number' ? vendorSettings.mileage_rate : 0.55

  // Mirrors getEntryCharge in src/lib/oj-projects/charges.ts.
  const projectValueByInvoice = new Map<string, number>()
  for (const entry of entries || []) {
    if (entry.billable === false) continue
    const invoiceId = String(entry.invoice_id)
    const vatRate = typeof entry.vat_rate_snapshot === 'number' ? entry.vat_rate_snapshot : defaultVatRate
    let incVat = 0
    if (entry.entry_type === 'mileage') {
      const exVat = roundMoney(Number(entry.miles || 0) * Number(entry.mileage_rate_snapshot ?? defaultMileageRate))
      const mileageVat = mileageVatRate(entry)
      incVat = roundMoney(exVat + roundMoney(exVat * (mileageVat / 100)))
    } else if (entry.entry_type === 'one_off') {
      const exVat = roundMoney(Number(entry.amount_ex_vat_snapshot || 0))
      incVat = roundMoney(exVat + roundMoney(exVat * (vatRate / 100)))
    } else {
      const hours = Number(entry.duration_minutes_rounded || 0) / 60
      const exVat = roundMoney(hours * Number(entry.hourly_rate_ex_vat_snapshot ?? defaultHourlyRate))
      incVat = roundMoney(exVat + roundMoney(exVat * (vatRate / 100)))
    }
    projectValueByInvoice.set(invoiceId, roundMoney((projectValueByInvoice.get(invoiceId) || 0) + incVat))
  }

  const invoiceIds = Array.from(new Set((entries || []).map((e) => e.invoice_id).filter(Boolean)))

  if (invoiceIds.length === 0) {
    return {
      invoices: [],
      totals: { totalBilled: 0, totalPaid: 0, totalOutstanding: 0 },
    }
  }

  // Fetch invoices with their payments
  const { data: invoices, error: invoicesError } = await supabase
    .from('invoices')
    .select(`
      id,
      invoice_number,
      invoice_date,
      status,
      total_amount,
      payments:invoice_payments(
        id,
        payment_date,
        amount,
        payment_method
      )
    `)
    .in('id', invoiceIds)
    .is('deleted_at', null)
    .order('invoice_date', { ascending: false })

  if (invoicesError) return { error: invoicesError.message }

  let totalBilled = 0
  let totalPaid = 0

  const mapped = (invoices || []).map((inv: any) => {
    const invoiceTotal = Number(inv.total_amount || 0)
    const payments = (inv.payments || []) as Array<{
      id: string
      payment_date: string | null
      amount: number
      payment_method: string | null
    }>
    const invoicePaid = payments.reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0)

    // This project's slice of the invoice, and the same slice of what has been
    // paid against it. Falls back to the whole invoice only when we cannot
    // value the entries at all, so the figure is never silently zero.
    const projectShare = projectValueByInvoice.get(String(inv.id))
    const total = typeof projectShare === 'number' ? Math.min(projectShare, invoiceTotal || projectShare) : invoiceTotal
    const shareRatio = invoiceTotal > 0 ? Math.min(total / invoiceTotal, 1) : 1
    const paid = roundMoney(invoicePaid * shareRatio)

    totalBilled += total
    totalPaid += paid

    return {
      invoice: {
        id: inv.id,
        number: inv.invoice_number,
        date: inv.invoice_date,
        status: inv.status,
        total,
        paid,
        invoiceTotal,
        invoicePaid: roundMoney(invoicePaid),
      },
      payments: payments.map((p: any) => ({
        id: p.id,
        date: p.payment_date,
        amount: Number(p.amount || 0),
        method: p.payment_method,
      })),
    }
  })

  return {
    invoices: mapped,
    totals: {
      totalBilled: Math.round((totalBilled + Number.EPSILON) * 100) / 100,
      totalPaid: Math.round((totalPaid + Number.EPSILON) * 100) / 100,
      totalOutstanding: Math.round((totalBilled - totalPaid + Number.EPSILON) * 100) / 100,
    },
  }
}

export async function updateProjectStatus(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'edit')
  if (!hasPermission) return { error: 'You do not have permission to edit projects' }

  const id = String(formData.get('id') || '')
  const status = String(formData.get('status') || '')

  if (!id) return { error: 'Project ID is required' }
  if (!['active', 'paused', 'completed', 'archived'].includes(status)) {
    return { error: 'Invalid status' }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const { data: updatedProject, error } = await supabase
    .from('oj_projects')
    .update({
      status,
      updated_at: new Date().toISOString()
    })
    .eq('id', id)
    .select('id')
    .maybeSingle()

  if (error) return { error: error.message }
  if (!updatedProject) return { error: 'Project not found' }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'update',
    resource_type: 'oj_project',
    resource_id: id,
    operation_status: 'success',
    additional_info: { status },
  })

  return { success: true as const }
}
