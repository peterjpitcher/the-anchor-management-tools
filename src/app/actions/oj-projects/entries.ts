'use server'

import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { generateProjectCode } from '@/lib/oj-projects/project-codes'
import { getEntryDatePeriod } from '@/lib/oj-projects/retainers'
import { resolveRetainerProject } from '@/lib/oj-projects/retainer-projects'
import { computeStatementCapTargetIncVat } from '@/lib/oj-projects/statement-cap'
import type { WorkHistoryPoint } from '@/lib/oj-projects/date-ranges'
import {
  buildOjInvoiceRevision,
  getOjInvoiceRevisionBlockReason,
  type OjInvoiceRevisionEntry,
  type OjInvoiceRevisionRecurringInstance,
} from '@/lib/oj-projects/invoice-revision'
import { revalidatePath, revalidateTag } from 'next/cache'
import { z } from 'zod'
import { formBooleanSchema } from '@/lib/forms/formBoolean'

function hasAtMostOneDecimalPlace(value: number): boolean {
  return Math.abs(Math.round(value * 10) - value * 10) < 0.000001
}

function quoteOrFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * One logged entry moves the figures on every OJ Projects screen and on the dashboard.
 * Without this only the tab that made the change sees fresh numbers; everywhere else
 * keeps serving the cached render until something unrelated invalidates it.
 */
function revalidateOjEntryPaths(projectId?: string | null): void {
  revalidatePath('/oj-projects')
  revalidatePath('/oj-projects/entries')
  revalidatePath('/oj-projects/projects')
  if (projectId) revalidatePath(`/oj-projects/projects/${projectId}`)
  revalidateTag('dashboard', { expire: 0 })
}

const MileageMilesSchema = z.coerce
  .number()
  .finite('Miles must be a valid number')
  .min(0.1, 'Miles must be at least 0.1')
  .refine(hasAtMostOneDecimalPlace, 'Miles must be rounded to 1 decimal place')

const TimeEntrySchema = z.object({
  vendor_id: z.string().uuid('Invalid vendor ID'),
  project_id: z.string().uuid('Invalid project ID').optional().or(z.literal('')).optional(),
  entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
  duration_minutes: z.coerce.number().min(1, 'Duration must be at least 1 minute'),
  work_type_id: z.string().uuid('Invalid work type').optional().or(z.literal('')).optional(),
  description: z.string().max(5000).optional(),
  internal_notes: z.string().max(10000).optional(),
  billable: formBooleanSchema,
})

const MileageEntrySchema = z.object({
  vendor_id: z.string().uuid('Invalid vendor ID'),
  project_id: z.string().uuid('Invalid project ID').optional().or(z.literal('')).optional(),
  entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
  miles: MileageMilesSchema,
  description: z.string().max(5000).optional(),
  internal_notes: z.string().max(10000).optional(),
  billable: formBooleanSchema,
})

const OneOffChargeSchema = z.object({
  vendor_id: z.string().uuid('Invalid vendor ID'),
  project_id: z.string().uuid('Invalid project ID').optional().or(z.literal('')).optional(),
  entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
  amount_ex_vat: z.coerce.number().positive('Amount must be greater than 0'),
  description: z.string().max(5000).optional(),
  internal_notes: z.string().max(10000).optional(),
  billable: formBooleanSchema,
})

const UpdateEntrySchema = z.object({
  id: z.string().uuid('Invalid entry ID'),
  entry_type: z.enum(['time', 'mileage', 'one_off'] as const),
  vendor_id: z.string().uuid('Invalid vendor ID'),
  project_id: z.string().uuid('Invalid project ID').optional().or(z.literal('')).optional(),
  entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
  duration_minutes: z.coerce.number().min(1).optional(),
  miles: MileageMilesSchema.optional(),
  amount_ex_vat: z.coerce.number().positive().optional(),
  work_type_id: z.string().uuid().optional().or(z.literal('')).optional(),
  description: z.string().max(5000).optional(),
  internal_notes: z.string().max(10000).optional(),
  billable: formBooleanSchema,
})

type VendorBillingSettings = {
  hourly_rate_ex_vat: number
  vat_rate: number
  mileage_rate: number
  retainer_included_hours_per_month: number | null
}

const VENDOR_SETTINGS_READ_ERROR = 'Could not read this client\'s billing rates, so the entry was not saved. Please try again.'

/**
 * The client's billing rates, or the standard rates (£75/h, 20% VAT, 55p a mile) when the client
 * genuinely has no settings row. A failed read is an error: falling back to the standard rates
 * then would snapshot the wrong rates onto the entry without anyone knowing.
 */
async function getVendorSettingsOrDefault(
  supabase: Awaited<ReturnType<typeof createClient>>,
  vendorId: string
): Promise<{ settings: VendorBillingSettings; error?: undefined } | { settings?: undefined; error: string }> {
  const { data, error } = await supabase
    .from('oj_vendor_billing_settings')
    .select('hourly_rate_ex_vat, vat_rate, mileage_rate, retainer_included_hours_per_month')
    .eq('vendor_id', vendorId)
    .maybeSingle()

  if (error) {
    console.error('Failed to read OJ vendor billing settings', { vendorId, error })
    return { error: VENDOR_SETTINGS_READ_ERROR }
  }

  return {
    settings: {
      hourly_rate_ex_vat: typeof data?.hourly_rate_ex_vat === 'number' ? data.hourly_rate_ex_vat : 75,
      vat_rate: typeof data?.vat_rate === 'number' ? data.vat_rate : 20,
      mileage_rate: typeof data?.mileage_rate === 'number' ? data.mileage_rate : 0.55,
      retainer_included_hours_per_month: typeof data?.retainer_included_hours_per_month === 'number' ? data.retainer_included_hours_per_month : null,
    },
  }
}

async function ensureProjectMatchesVendor(
  supabase: Awaited<ReturnType<typeof createClient>>,
  projectId: string,
  vendorId: string,
  entryDate: string
) {
  const { data: project, error } = await supabase
    .from('oj_projects')
    .select('id, vendor_id, status, is_retainer, retainer_period_yyyymm')
    .eq('id', projectId)
    .single()

  if (error) return { error: error.message }
  if (project.vendor_id !== vendorId) {
    return { error: 'Selected project does not belong to the selected vendor' }
  }
  if (project.status === 'completed' || project.status === 'archived') {
    if (project.is_retainer) {
      return { error: 'Cannot add entries to a closed retainer' }
    }
    return { error: 'Cannot add entries to a closed project' }
  }
  if (project.is_retainer && project.retainer_period_yyyymm !== getEntryDatePeriod(entryDate)) {
    return { error: 'Selected retainer does not match the entry date. Use Current retainer / General Work to route this entry to the correct monthly retainer.' }
  }
  return { success: true as const }
}

/** Shown when an entry's status moved (usually the billing run) between our read and the write. */
const ENTRY_CHANGED_MESSAGE =
  'This entry changed while you were working on it (it may have just been billed). Refresh the page and try again.'

const GENERAL_PROJECT_NAME = 'General Work'
const GENERAL_PROJECT_NOTES = 'Auto-created by OJ Projects for client-level entries without a specific project.'

function periodFromEntryDate(entryDate: string): string {
  return getEntryDatePeriod(entryDate)
}

async function createGeneralProject(
  supabase: Awaited<ReturnType<typeof createClient>>,
  vendorId: string
) {
  const projectCode = await generateProjectCode(supabase, vendorId)
  const { data, error } = await supabase
    .from('oj_projects')
    .insert({
      vendor_id: vendorId,
      project_code: projectCode,
      project_name: GENERAL_PROJECT_NAME,
      brief: 'Default bucket for ad hoc client work that is not tied to a specific project.',
      internal_notes: GENERAL_PROJECT_NOTES,
      deadline: null,
      budget_ex_vat: null,
      budget_hours: null,
      status: 'active',
      is_retainer: false,
      retainer_period_yyyymm: null,
    })
    .select('id')
    .single()

  if (error) return { error: error.message }
  return { projectId: data.id as string }
}

async function resolveGeneralProject(
  supabase: Awaited<ReturnType<typeof createClient>>,
  vendorId: string
) {
  const { data: existing, error: existingError } = await supabase
    .from('oj_projects')
    .select('id')
    .eq('vendor_id', vendorId)
    .eq('is_retainer', false)
    .eq('project_name', GENERAL_PROJECT_NAME)
    .in('status', ['active', 'paused'])
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (existingError) return { error: existingError.message }
  if (existing?.id) return { projectId: existing.id as string }

  return createGeneralProject(supabase, vendorId)
}

/**
 * Delegates to the shared helper so an on-demand retainer created here is
 * indistinguishable from one the nightly cron creates. These two used to hold
 * separate copies and produced different codes and names for the same thing.
 */
async function resolveRetainerProjectForEntry(
  supabase: Awaited<ReturnType<typeof createClient>>,
  vendorId: string,
  entryDate: string,
  includedHours: number
) {
  const periodYyyymm = periodFromEntryDate(entryDate)

  const result = await resolveRetainerProject(supabase, {
    vendorId,
    periodYyyymm,
    includedHours,
  })

  if ('error' in result) return { error: result.error }
  return { projectId: result.projectId }
}

async function resolveProjectForEntry(
  supabase: Awaited<ReturnType<typeof createClient>>,
  input: { projectId?: string | null; vendorId: string; entryDate: string }
) {
  if (input.projectId) {
    const match = await ensureProjectMatchesVendor(supabase, input.projectId, input.vendorId, input.entryDate)
    if ('error' in match) return { error: match.error }
    return { projectId: input.projectId }
  }

  const settingsResult = await getVendorSettingsOrDefault(supabase, input.vendorId)
  if (settingsResult.error !== undefined) return { error: settingsResult.error }
  const settings = settingsResult.settings
  const includedHours = Number(settings.retainer_included_hours_per_month || 0)
  if (Number.isFinite(includedHours) && includedHours > 0) {
    return resolveRetainerProjectForEntry(supabase, input.vendorId, input.entryDate, includedHours)
  }

  return resolveGeneralProject(supabase, input.vendorId)
}

async function getWorkTypeName(
  supabase: Awaited<ReturnType<typeof createClient>>,
  workTypeId: string | null
) {
  if (!workTypeId) return null
  const { data } = await supabase
    .from('oj_work_types')
    .select('name')
    .eq('id', workTypeId)
    .maybeSingle()
  return data?.name ? String(data.name) : null
}

type RevisableLinkedInvoice = {
  id: string
  invoice_number: string
  status: string | null
}

type OjInvoiceRevisionResult = {
  invoice_id: string
  invoice_number: string
  previous_total_amount: number
  total_amount: number
  mode: 'updated' | 'replacement'
  voided_invoice_id?: string
  voided_invoice_number?: string
}

function encodeInvoiceSequence(sequence: number): string {
  return `INV-${(sequence + 5000).toString(36).toUpperCase().padStart(5, '0')}`
}

async function generateInvoiceNumber(admin: ReturnType<typeof createAdminClient>): Promise<string> {
  const { data, error } = await admin
    .rpc('get_and_increment_invoice_series', { p_series_code: 'INV' })
    .single()

  if (error) {
    throw new Error(error.message || 'Failed to generate replacement invoice number')
  }

  const sequence = Number((data as { next_sequence?: number } | null)?.next_sequence)
  if (!Number.isFinite(sequence)) {
    throw new Error('Replacement invoice number sequence was invalid')
  }

  return encodeInvoiceSequence(sequence)
}

async function getLinkedInvoiceForRevision(input: {
  invoiceId: string | null
  vendorId: string
}) {
  if (!input.invoiceId) {
    return { error: 'Billed entry is not linked to an invoice' }
  }

  const hasInvoicePermission = await checkUserPermission('invoices', 'edit')
  if (!hasInvoicePermission) {
    return { error: 'You do not have permission to revise linked invoices' }
  }

  const admin = createAdminClient()
  const { data: invoice, error: invoiceError } = await admin
    .from('invoices')
    .select('id, invoice_number, vendor_id, status')
    .eq('id', input.invoiceId)
    .is('deleted_at', null)
    .maybeSingle()

  if (invoiceError) return { error: invoiceError.message }
  if (!invoice) return { error: 'Linked invoice not found' }
  if (invoice.vendor_id !== input.vendorId) {
    return { error: 'Linked invoice does not belong to the entry client' }
  }

  const { count: paymentCount, error: paymentError } = await admin
    .from('invoice_payments')
    .select('id', { count: 'exact', head: true })
    .eq('invoice_id', input.invoiceId)

  if (paymentError) return { error: paymentError.message }

  const blockReason = getOjInvoiceRevisionBlockReason(invoice, paymentCount ?? 0)
  if (blockReason) return { error: blockReason }

  return { invoice: invoice as RevisableLinkedInvoice }
}

function serializeInvoiceLineItems(invoiceId: string, lineItems: Array<{
  catalog_item_id?: string | null
  description: string
  quantity: number
  unit_price: number
  discount_percentage: number
  vat_rate: number
}>) {
  return lineItems.map((item) => ({
    invoice_id: invoiceId,
    catalog_item_id: item.catalog_item_id || null,
    description: item.description,
    quantity: item.quantity,
    unit_price: item.unit_price,
    discount_percentage: item.discount_percentage,
    vat_rate: item.vat_rate,
  }))
}

async function recalculateLinkedOjInvoice(input: {
  invoiceId: string
  changedEntryId: string
  user?: { id?: string | null; email?: string | null } | null
}): Promise<{ invoiceRevision: OjInvoiceRevisionResult } | { error: string }> {
  const admin = createAdminClient()
  const { data: invoice, error: invoiceError } = await admin
    .from('invoices')
    .select('id, invoice_number, vendor_id, invoice_date, due_date, reference, status, total_amount, notes, internal_notes, invoice_discount_percentage')
    .eq('id', input.invoiceId)
    .is('deleted_at', null)
    .maybeSingle()

  if (invoiceError) return { error: invoiceError.message }
  if (!invoice) return { error: 'Linked invoice not found' }

  const { count: paymentCount, error: paymentError } = await admin
    .from('invoice_payments')
    .select('id', { count: 'exact', head: true })
    .eq('invoice_id', input.invoiceId)

  if (paymentError) return { error: paymentError.message }

  const blockReason = getOjInvoiceRevisionBlockReason(invoice, paymentCount ?? 0)
  if (blockReason) return { error: blockReason }

  const invoiceStatus = String(invoice.status || '')
  if (!['draft', 'sent', 'overdue'].includes(invoiceStatus)) {
    return { error: 'Only draft or sent unpaid invoices can be revised from OJ Projects entries' }
  }

  const [
    { data: entries, error: entriesError },
    { data: recurringInstances, error: recurringError },
    { data: settings, error: settingsError },
  ] = await Promise.all([
    admin
      .from('oj_entries')
      .select(`
        id,
        entry_type,
        entry_date,
        project_id,
        duration_minutes_rounded,
        miles,
        hourly_rate_ex_vat_snapshot,
        vat_rate_snapshot,
        mileage_rate_snapshot,
        amount_ex_vat_snapshot,
        billable,
        description,
        work_type_name_snapshot,
        project:oj_projects(
          project_code,
          project_name
        ),
        work_type:oj_work_types(
          name
        )
      `)
      .eq('invoice_id', input.invoiceId)
      .order('entry_date', { ascending: true })
      .order('created_at', { ascending: true }),
    admin
      .from('oj_recurring_charge_instances')
      .select(`
        id,
        period_yyyymm,
        description_snapshot,
        amount_ex_vat_snapshot,
        vat_rate_snapshot,
        sort_order_snapshot,
        recurring_charge:oj_vendor_recurring_charges(
          is_active
        )
      `)
      .eq('invoice_id', input.invoiceId)
      .order('period_end', { ascending: true })
      .order('sort_order_snapshot', { ascending: true })
      .order('created_at', { ascending: true }),
    admin
      .from('oj_vendor_billing_settings')
      .select('hourly_rate_ex_vat, mileage_rate, vat_rate, statement_mode, billing_mode, monthly_cap_inc_vat')
      .eq('vendor_id', invoice.vendor_id)
      .maybeSingle(),
  ])

  if (entriesError) return { error: entriesError.message }
  if (recurringError) return { error: recurringError.message }
  if (settingsError) return { error: settingsError.message }

  const revisedAtIso = new Date().toISOString()
  const linkedEntries = (entries || []) as OjInvoiceRevisionEntry[]
  const linkedRecurringInstances = (recurringInstances || []) as OjInvoiceRevisionRecurringInstance[]
  const replacementInvoiceNumber = invoiceStatus === 'draft' ? null : await generateInvoiceNumber(admin)
  const invoiceForRevision = replacementInvoiceNumber
    ? { ...invoice, invoice_number: replacementInvoiceNumber }
    : invoice

  // A statement-mode capped client is billed a flat monthly amount while they
  // owe anything. Without this, editing one entry rebuilt the invoice from its
  // remaining items and quietly billed the client less than the agreed figure,
  // leaving the difference uncollected instead of rolling it into the debt.
  let statementCapTargetIncVat: number | null = null
  try {
    statementCapTargetIncVat = await computeStatementCapTargetIncVat({
      client: admin,
      vendorId: invoice.vendor_id,
      invoiceId: invoice.id,
      invoiceDate: invoice.invoice_date,
      reference: invoice.reference,
      settings,
      linkedEntries,
      linkedRecurringInstances,
    })
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Failed to work out the monthly cap for this invoice',
    }
  }

  let revision
  try {
    revision = buildOjInvoiceRevision({
      invoice: invoiceForRevision,
      settings,
      entries: linkedEntries,
      recurringInstances: linkedRecurringInstances,
      revisedAtIso,
      statementCapTargetIncVat,
    })
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to rebuild invoice' }
  }

  const previousTotal = Number(invoice.total_amount || 0)

  if (invoiceStatus !== 'draft') {
    const replacementEntryIds = linkedEntries
      .filter((entry) => entry.billable !== false)
      .map((entry) => entry.id)
    const replacementRecurringIds = linkedRecurringInstances
      .filter((instance) => instance.recurring_charge?.is_active !== false)
      .map((instance) => instance.id)
    const replacementNotes = `Replacement for voided invoice ${invoice.invoice_number}.\n\n${revision.notes}`
    const replacementInternalNotes = `${revision.internalNotes}\n\n[OJ_PROJECTS_REPLACES ${revisedAtIso}] Replaces invoice ${invoice.invoice_number} (${invoice.id}). Replacement created as draft for review before sending.`

    const { data: replacementResult, error: replacementError } = await (admin as any).rpc('replace_oj_invoice_transaction', {
      p_old_invoice_id: input.invoiceId,
      p_replacement_invoice_data: {
        invoice_number: replacementInvoiceNumber,
        vendor_id: invoice.vendor_id,
        invoice_date: invoice.invoice_date,
        due_date: invoice.due_date,
        reference: invoice.reference,
        invoice_discount_percentage: invoice.invoice_discount_percentage || 0,
        subtotal_amount: revision.totals.subtotalBeforeInvoiceDiscount,
        discount_amount: revision.totals.invoiceDiscountAmount,
        vat_amount: revision.totals.vatAmount,
        total_amount: revision.totals.totalAmount,
        notes: replacementNotes,
        internal_notes: replacementInternalNotes,
      },
      p_line_items: revision.lineItems,
      p_entry_ids: replacementEntryIds,
      p_recurring_instance_ids: replacementRecurringIds,
      p_void_reason: `OJ Projects entry revised; replaced by ${replacementInvoiceNumber}`,
      p_changed_entry_id: input.changedEntryId,
    })

    if (replacementError) return { error: replacementError.message || 'Failed to create replacement invoice' }

    const replacementInvoice = (replacementResult as any)?.replacement_invoice
    if (!replacementInvoice?.id || !replacementInvoice?.invoice_number) {
      return { error: 'Replacement invoice was created but the response was invalid' }
    }

    await logAuditEvent({
      user_id: input.user?.id || undefined,
      user_email: input.user?.email || undefined,
      operation_type: 'update',
      resource_type: 'invoice',
      resource_id: input.invoiceId,
      operation_status: 'success',
      old_values: { status: invoice.status, total_amount: previousTotal },
      new_values: {
        status: 'void',
        replacement_invoice_id: replacementInvoice.id,
        replacement_invoice_number: replacementInvoice.invoice_number,
        total_amount: revision.totals.totalAmount,
      },
      additional_info: {
        action: 'oj_projects_invoice_replacement',
        invoice_number: invoice.invoice_number,
        replacement_invoice_number: replacementInvoice.invoice_number,
        changed_entry_id: input.changedEntryId,
      },
    })

    revalidatePath('/invoices')
    revalidatePath(`/invoices/${input.invoiceId}`)
    revalidatePath(`/invoices/${replacementInvoice.id}`)
    revalidatePath('/oj-projects')
    revalidatePath('/oj-projects/entries')
    revalidateTag('dashboard', { expire: 0 })

    return {
      invoiceRevision: {
        invoice_id: String(replacementInvoice.id),
        invoice_number: String(replacementInvoice.invoice_number),
        previous_total_amount: previousTotal,
        total_amount: Number(replacementInvoice.total_amount || revision.totals.totalAmount),
        mode: 'replacement',
        voided_invoice_id: input.invoiceId,
        voided_invoice_number: String(invoice.invoice_number),
      },
    }
  }

  const { data: updatedInvoice, error: updateError } = await admin
    .from('invoices')
    .update({
      subtotal_amount: revision.totals.subtotalBeforeInvoiceDiscount,
      discount_amount: revision.totals.invoiceDiscountAmount,
      vat_amount: revision.totals.vatAmount,
      total_amount: revision.totals.totalAmount,
      notes: revision.notes,
      internal_notes: revision.internalNotes,
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.invoiceId)
    .not('status', 'in', '(paid,partially_paid,void,written_off)')
    .is('deleted_at', null)
    .select('id, invoice_number, total_amount')
    .maybeSingle()

  if (updateError) return { error: updateError.message }
  if (!updatedInvoice) return { error: 'Invoice could not be revised because it is no longer unpaid' }

  const { error: deleteLineItemsError } = await admin
    .from('invoice_line_items')
    .delete()
    .eq('invoice_id', input.invoiceId)

  if (deleteLineItemsError) return { error: deleteLineItemsError.message }

  const { error: insertLineItemsError } = await admin
    .from('invoice_line_items')
    .insert(serializeInvoiceLineItems(input.invoiceId, revision.lineItems))

  if (insertLineItemsError) return { error: insertLineItemsError.message }

  const { error: detachNonBillableEntriesError } = await admin
    .from('oj_entries')
    .update({
      invoice_id: null,
      billing_run_id: null,
      status: 'unbilled',
      billed_at: null,
      paid_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('invoice_id', input.invoiceId)
    .eq('billable', false)

  if (detachNonBillableEntriesError) return { error: detachNonBillableEntriesError.message }

  await logAuditEvent({
    user_id: input.user?.id || undefined,
    user_email: input.user?.email || undefined,
    operation_type: 'update',
    resource_type: 'invoice',
    resource_id: input.invoiceId,
    operation_status: 'success',
    old_values: { total_amount: previousTotal },
    new_values: { total_amount: revision.totals.totalAmount },
    additional_info: {
      action: 'oj_projects_invoice_revision',
      invoice_number: invoice.invoice_number,
      changed_entry_id: input.changedEntryId,
    },
  })

  revalidatePath('/invoices')
  revalidatePath(`/invoices/${input.invoiceId}`)
  revalidatePath('/oj-projects')
  revalidatePath('/oj-projects/entries')
  revalidateTag('dashboard', { expire: 0 })

  return {
    invoiceRevision: {
      invoice_id: input.invoiceId,
      invoice_number: String(updatedInvoice.invoice_number || invoice.invoice_number),
      previous_total_amount: previousTotal,
      total_amount: Number(updatedInvoice.total_amount || revision.totals.totalAmount),
      mode: 'updated',
    },
  }
}

async function buildUpdateEntryResult(input: {
  entry: any
  revisableInvoice: RevisableLinkedInvoice | null
  user?: { id?: string | null; email?: string | null } | null
}) {
  revalidateOjEntryPaths(input.entry?.project_id)

  if (!input.revisableInvoice) {
    return { entry: input.entry, success: true as const }
  }

  const revision = await recalculateLinkedOjInvoice({
    invoiceId: input.revisableInvoice.id,
    changedEntryId: input.entry.id,
    user: input.user,
  })

  if ('error' in revision) {
    return {
      entry: input.entry,
      error: `Entry updated, but linked invoice ${input.revisableInvoice.invoice_number} could not be revised: ${revision.error}`,
    }
  }

  return { entry: input.entry, success: true as const, invoiceRevision: revision.invoiceRevision }
}

async function buildDeleteEntryResult(input: {
  entry: { id: string }
  projectId?: string | null
  revisableInvoice: RevisableLinkedInvoice | null
  user?: { id?: string | null; email?: string | null } | null
}) {
  revalidateOjEntryPaths(input.projectId)

  if (!input.revisableInvoice) {
    return { success: true as const }
  }

  const revision = await recalculateLinkedOjInvoice({
    invoiceId: input.revisableInvoice.id,
    changedEntryId: input.entry.id,
    user: input.user,
  })

  if ('error' in revision) {
    return {
      error: `Entry deleted, but linked invoice ${input.revisableInvoice.invoice_number} could not be revised: ${revision.error}`,
    }
  }

  return { success: true as const, invoiceRevision: revision.invoiceRevision }
}

/**
 * Ceiling for a getEntries call that asks for neither a page nor a limit, such
 * as the overview's current-month fetch. Well above any real month, and low
 * enough to stay a cheap query.
 */
const UNPAGED_ENTRY_LIMIT = 5000

export async function getEntries(options?: {
  vendorId?: string
  projectId?: string
  status?: string
  entryType?: string
  billing?: string
  search?: string
  invoiceSearch?: string
  startDate?: string
  endDate?: string
  limit?: number
  page?: number
  pageSize?: number
  /**
   * Ask the database for the exact matching total (default true). Callers that ignore
   * `total` pass false to skip the count; `total` is then the number of rows returned.
   */
  withCount?: boolean
}) {
  const hasPermission = await checkUserPermission('oj_projects', 'view')
  if (!hasPermission) return { error: 'You do not have permission to view entries' }

  const withCount = options?.withCount !== false
  const pageSize = options?.pageSize ? Math.max(1, Math.min(500, options.pageSize)) : null
  const page = options?.page ? Math.max(1, options.page) : 1
  const supabase = await createClient()

  const search = options?.search?.trim()
  let matchingProjectIds: string[] = []
  let matchingVendorIds: string[] = []
  let matchingSearchInvoiceIds: string[] = []

  if (search) {
    const pattern = `%${search}%`
    const quotedPattern = quoteOrFilterValue(pattern)
    const [projectsResult, vendorsResult, invoicesResult] = await Promise.all([
      supabase
        .from('oj_projects')
        .select('id')
        .or(`project_name.ilike.${quotedPattern},project_code.ilike.${quotedPattern}`)
        .limit(1000),
      supabase.from('invoice_vendors').select('id').ilike('name', pattern).limit(1000),
      supabase.from('invoices').select('id').ilike('invoice_number', pattern).limit(1000),
    ])

    const searchError = projectsResult.error || vendorsResult.error || invoicesResult.error
    if (searchError) return { error: searchError.message }

    matchingProjectIds = (projectsResult.data || []).map((row) => row.id)
    matchingVendorIds = (vendorsResult.data || []).map((row) => row.id)
    matchingSearchInvoiceIds = (invoicesResult.data || []).map((row) => row.id)
  }

  const invoiceSearch = options?.invoiceSearch?.trim()
  let matchingInvoiceIds: string[] = []
  if (invoiceSearch) {
    const { data: invoices, error: invoiceError } = await supabase
      .from('invoices')
      .select('id')
      .ilike('invoice_number', `%${invoiceSearch}%`)
      .limit(1000)

    if (invoiceError) return { error: invoiceError.message }
    matchingInvoiceIds = (invoices || []).map((row) => row.id)
    if (z.string().uuid().safeParse(invoiceSearch).success) matchingInvoiceIds.push(invoiceSearch)

    if (matchingInvoiceIds.length === 0) {
      return { entries: [], total: 0, page, pageSize: pageSize ?? options?.limit ?? 0 }
    }
  }

  let query = supabase
    .from('oj_entries')
    .select(`
      *,
      project:oj_projects(
        id,
        project_code,
        project_name,
        is_retainer,
        retainer_period_yyyymm
      ),
      vendor:invoice_vendors(
        id,
        name
      ),
      invoice:invoices(
        id,
        invoice_number,
        status,
        total_amount
      ),
      work_type:oj_work_types(
        id,
        name
      )
    `, withCount ? { count: 'exact' } : undefined)
    .order('entry_date', { ascending: false })
    .order('created_at', { ascending: false })

  if (options?.vendorId) query = query.eq('vendor_id', options.vendorId)
  if (options?.projectId) query = query.eq('project_id', options.projectId)
  if (options?.status && options.status !== 'all') query = query.eq('status', options.status)
  if (options?.entryType && options.entryType !== 'all') query = query.eq('entry_type', options.entryType)
  if (options?.billing === 'billable') query = query.eq('billable', true)
  if (options?.billing === 'non_billable') query = query.eq('billable', false)
  if (invoiceSearch) query = query.in('invoice_id', Array.from(new Set(matchingInvoiceIds)))
  if (search) {
    const pattern = `%${search}%`
    const quotedPattern = quoteOrFilterValue(pattern)
    const clauses = [`description.ilike.${quotedPattern}`]
    if (matchingProjectIds.length > 0) clauses.push(`project_id.in.(${matchingProjectIds.join(',')})`)
    if (matchingVendorIds.length > 0) clauses.push(`vendor_id.in.(${matchingVendorIds.join(',')})`)
    if (matchingSearchInvoiceIds.length > 0) clauses.push(`invoice_id.in.(${matchingSearchInvoiceIds.join(',')})`)
    query = query.or(clauses.join(','))
  }
  if (options?.startDate) query = query.gte('entry_date', options.startDate)
  if (options?.endDate) query = query.lte('entry_date', options.endDate)
  if (pageSize) {
    const from = (page - 1) * pageSize
    query = query.range(from, from + pageSize - 1)
  } else {
    // An unbounded select is silently capped by PostgREST, which truncates the
    // caller's figures with no signal. Always ask for an explicit bound so the
    // returned `total` can be compared against the rows actually delivered.
    query = query.limit(options?.limit ?? UNPAGED_ENTRY_LIMIT)
  }

  const { data, error, count } = await query
  if (error) return { error: error.message }
  return {
    entries: data || [],
    total: count ?? data?.length ?? 0,
    page,
    pageSize: pageSize ?? options?.limit ?? data?.length ?? 0,
  }
}

/**
 * Every billable entry still waiting to be invoiced, with no date window. Scoping this to
 * the current month used to hide older unbilled work, which is exactly the work most worth
 * chasing. `billable` and `status` are both NOT NULL, so plain equality is exact.
 */
export async function getBillableUnbilledCount(options?: {
  vendorId?: string
}): Promise<{ count?: number; error?: string }> {
  const hasPermission = await checkUserPermission('oj_projects', 'view')
  if (!hasPermission) return { error: 'You do not have permission to view entries' }

  const supabase = await createClient()
  let query = supabase
    .from('oj_entries')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'unbilled')
    .eq('billable', true)

  if (options?.vendorId) query = query.eq('vendor_id', options.vendorId)

  const { count, error } = await query
  if (error) return { error: error.message }
  return { count: count ?? 0 }
}

/**
 * Daily logged hours for the Work History chart. Deliberately narrow: no joins and only
 * the two columns the chart needs, so a 365-day window stays cheap to fetch and to ship.
 */
export async function getEntryHoursByDate(options: {
  vendorId?: string
  startDate: string
  endDate: string
}): Promise<{ points?: WorkHistoryPoint[]; error?: string }> {
  const hasPermission = await checkUserPermission('oj_projects', 'view')
  if (!hasPermission) return { error: 'You do not have permission to view entries' }

  const supabase = await createClient()

  // A year of entries can pass the 1,000-row ceiling of a single request, which would
  // silently drop hours from the chart, so page through the whole window. The stable
  // order keeps pages from overlapping or skipping rows.
  let rows: Array<{ entry_date: string | null; duration_minutes_rounded: number | null }>
  try {
    rows = await fetchAllRows((from, to) => {
      let query = supabase
        .from('oj_entries')
        .select('entry_date, duration_minutes_rounded')
        .eq('entry_type', 'time')
        .gte('entry_date', options.startDate)
        .lte('entry_date', options.endDate)

      if (options.vendorId) query = query.eq('vendor_id', options.vendorId)

      return query
        .order('entry_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
    }, { label: 'Work history hours' })
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to load work history' }
  }

  return {
    points: rows.map((row) => ({
      date: String(row.entry_date || ''),
      hours: Number(row.duration_minutes_rounded || 0) / 60,
    })),
  }
}

export async function createTimeEntry(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'create')
  if (!hasPermission) return { error: 'You do not have permission to create entries' }

  const parsed = TimeEntrySchema.safeParse({
    vendor_id: formData.get('vendor_id'),
    project_id: formData.get('project_id') || undefined,
    entry_date: formData.get('entry_date'),
    duration_minutes: formData.get('duration_minutes'),
    work_type_id: formData.get('work_type_id') || undefined,
    description: formData.get('description') || undefined,
    internal_notes: formData.get('internal_notes') || undefined,
    billable: formData.get('billable') ?? undefined,
  })
  if (!parsed.success) return { error: parsed.error.errors[0].message }

  const rawMinutes = parsed.data.duration_minutes
  const roundedMinutes = Math.ceil(rawMinutes / 15) * 15
  if (roundedMinutes <= 0) return { error: 'Invalid duration after rounding' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const projectResolution = await resolveProjectForEntry(supabase, {
    projectId: parsed.data.project_id || null,
    vendorId: parsed.data.vendor_id,
    entryDate: parsed.data.entry_date,
  })
  if ('error' in projectResolution) return { error: projectResolution.error }

  const workTypeId = parsed.data.work_type_id ? String(parsed.data.work_type_id) : null
  const [settingsResult, workTypeName] = await Promise.all([
    getVendorSettingsOrDefault(supabase, parsed.data.vendor_id),
    getWorkTypeName(supabase, workTypeId),
  ])
  if (settingsResult.error !== undefined) return { error: settingsResult.error }
  const settings = settingsResult.settings

  const { data, error } = await supabase
    .from('oj_entries')
    .insert({
      vendor_id: parsed.data.vendor_id,
      project_id: projectResolution.projectId,
      entry_type: 'time',
      entry_date: parsed.data.entry_date,
      start_at: null,
      end_at: null,
      duration_minutes_raw: rawMinutes,
      duration_minutes_rounded: roundedMinutes,
      miles: null,
      work_type_id: workTypeId,
      work_type_name_snapshot: workTypeName,
      description: parsed.data.description || null,
      internal_notes: parsed.data.internal_notes || null,
      billable: parsed.data.billable ?? true,
      status: 'unbilled',
      hourly_rate_ex_vat_snapshot: settings.hourly_rate_ex_vat,
      vat_rate_snapshot: settings.vat_rate,
      mileage_rate_snapshot: null,
    })
    .select('*')
    .single()

  if (error) return { error: error.message }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'create',
    resource_type: 'oj_entry',
    resource_id: data.id,
    operation_status: 'success',
    new_values: {
      entry_type: 'time',
      project_id: data.project_id,
      entry_date: data.entry_date,
      duration_minutes_rounded: data.duration_minutes_rounded,
    },
  })

  revalidateOjEntryPaths(data.project_id)

  return { entry: data, success: true as const }
}

export async function createMileageEntry(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'create')
  if (!hasPermission) return { error: 'You do not have permission to create entries' }

  const parsed = MileageEntrySchema.safeParse({
    vendor_id: formData.get('vendor_id'),
    project_id: formData.get('project_id') || undefined,
    entry_date: formData.get('entry_date'),
    miles: formData.get('miles'),
    description: formData.get('description') || undefined,
    internal_notes: formData.get('internal_notes') || undefined,
    billable: formData.get('billable') ?? undefined,
  })
  if (!parsed.success) return { error: parsed.error.errors[0].message }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const projectResolution = await resolveProjectForEntry(supabase, {
    projectId: parsed.data.project_id || null,
    vendorId: parsed.data.vendor_id,
    entryDate: parsed.data.entry_date,
  })
  if ('error' in projectResolution) return { error: projectResolution.error }

  const settingsResult = await getVendorSettingsOrDefault(supabase, parsed.data.vendor_id)
  if (settingsResult.error !== undefined) return { error: settingsResult.error }
  const settings = settingsResult.settings

  const { data, error } = await supabase
    .from('oj_entries')
    .insert({
      vendor_id: parsed.data.vendor_id,
      project_id: projectResolution.projectId,
      entry_type: 'mileage',
      entry_date: parsed.data.entry_date,
      start_at: null,
      end_at: null,
      duration_minutes_raw: null,
      duration_minutes_rounded: null,
      miles: parsed.data.miles,
      work_type_id: null,
      work_type_name_snapshot: null,
      description: parsed.data.description || null,
      internal_notes: parsed.data.internal_notes || null,
      billable: parsed.data.billable ?? true,
      status: 'unbilled',
      hourly_rate_ex_vat_snapshot: null,
      vat_rate_snapshot: settings.vat_rate,
      mileage_rate_snapshot: settings.mileage_rate,
    })
    .select('*')
    .single()

  if (error) return { error: error.message }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'create',
    resource_type: 'oj_entry',
    resource_id: data.id,
    operation_status: 'success',
    new_values: { entry_type: 'mileage', project_id: data.project_id, entry_date: data.entry_date, miles: data.miles },
  })

  revalidateOjEntryPaths(data.project_id)

  return { entry: data, success: true as const }
}

export async function createOneOffCharge(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'create')
  if (!hasPermission) return { error: 'You do not have permission to create entries' }

  const parsed = OneOffChargeSchema.safeParse({
    vendor_id: formData.get('vendor_id'),
    project_id: formData.get('project_id') || undefined,
    entry_date: formData.get('entry_date'),
    amount_ex_vat: formData.get('amount_ex_vat'),
    description: formData.get('description') || undefined,
    internal_notes: formData.get('internal_notes') || undefined,
    billable: formData.get('billable') ?? undefined,
  })
  if (!parsed.success) return { error: parsed.error.errors[0].message }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const projectResolution = await resolveProjectForEntry(supabase, {
    projectId: parsed.data.project_id || null,
    vendorId: parsed.data.vendor_id,
    entryDate: parsed.data.entry_date,
  })
  if ('error' in projectResolution) return { error: projectResolution.error }

  const settingsResult = await getVendorSettingsOrDefault(supabase, parsed.data.vendor_id)
  if (settingsResult.error !== undefined) return { error: settingsResult.error }
  const settings = settingsResult.settings

  const { data, error } = await supabase
    .from('oj_entries')
    .insert({
      vendor_id: parsed.data.vendor_id,
      project_id: projectResolution.projectId,
      entry_type: 'one_off',
      entry_date: parsed.data.entry_date,
      start_at: null,
      end_at: null,
      duration_minutes_raw: null,
      duration_minutes_rounded: null,
      miles: null,
      work_type_id: null,
      work_type_name_snapshot: null,
      description: parsed.data.description || null,
      internal_notes: parsed.data.internal_notes || null,
      billable: parsed.data.billable ?? true,
      status: 'unbilled',
      hourly_rate_ex_vat_snapshot: null,
      vat_rate_snapshot: settings.vat_rate,
      mileage_rate_snapshot: null,
      amount_ex_vat_snapshot: parsed.data.amount_ex_vat,
    })
    .select('*')
    .single()

  if (error) return { error: error.message }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'create',
    resource_type: 'oj_entry',
    resource_id: data.id,
    operation_status: 'success',
    new_values: { entry_type: 'one_off', project_id: data.project_id, entry_date: data.entry_date, amount_ex_vat_snapshot: data.amount_ex_vat_snapshot },
  })

  revalidateOjEntryPaths(data.project_id)

  return { entry: data, success: true as const }
}

export async function updateEntry(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'edit')
  if (!hasPermission) return { error: 'You do not have permission to edit entries' }

  const parsed = UpdateEntrySchema.safeParse({
    id: formData.get('id'),
    entry_type: formData.get('entry_type'),
    vendor_id: formData.get('vendor_id'),
    project_id: formData.get('project_id') || undefined,
    entry_date: formData.get('entry_date'),
    duration_minutes: formData.get('duration_minutes') || undefined,
    miles: formData.get('miles') ?? undefined,
    amount_ex_vat: formData.get('amount_ex_vat') || undefined,
    work_type_id: formData.get('work_type_id') || undefined,
    description: formData.get('description') || undefined,
    internal_notes: formData.get('internal_notes') || undefined,
    billable: formData.get('billable') ?? undefined,
  })
  if (!parsed.success) return { error: parsed.error.errors[0].message }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const { data: existing, error: fetchError } = await supabase
    .from('oj_entries')
    .select('id, status, start_at, end_at, entry_type, entry_date, invoice_id, vendor_id')
    .eq('id', parsed.data.id)
    .single()

  if (fetchError || !existing) return { error: fetchError?.message || 'Entry not found' }
  let revisableInvoice: RevisableLinkedInvoice | null = null
  if (existing.status !== 'unbilled') {
    if (!['billed', 'billing_pending'].includes(String(existing.status))) {
      return { error: 'Only unbilled or unpaid invoiced entries can be edited' }
    }

    const invoiceCheck = await getLinkedInvoiceForRevision({
      invoiceId: existing.invoice_id,
      vendorId: existing.vendor_id,
    })
    if ('error' in invoiceCheck) return { error: invoiceCheck.error }
    revisableInvoice = invoiceCheck.invoice
  }

  const projectResolution = await resolveProjectForEntry(supabase, {
    projectId: parsed.data.project_id || null,
    vendorId: parsed.data.vendor_id,
    entryDate: parsed.data.entry_date,
  })
  if ('error' in projectResolution) return { error: projectResolution.error }

  const entryWorkTypeId = parsed.data.entry_type === 'time' && parsed.data.work_type_id
    ? String(parsed.data.work_type_id)
    : null
  const [settingsResult, preloadedWorkTypeName] = await Promise.all([
    getVendorSettingsOrDefault(supabase, parsed.data.vendor_id),
    parsed.data.entry_type === 'time' ? getWorkTypeName(supabase, entryWorkTypeId) : Promise.resolve(null),
  ])
  if (settingsResult.error !== undefined) return { error: settingsResult.error }
  const settings = settingsResult.settings

  if (parsed.data.entry_type === 'time') {
    if (!parsed.data.duration_minutes) {
      return { error: 'Duration is required for time entries' }
    }

    const rawMinutes = parsed.data.duration_minutes
    const roundedMinutes = Math.ceil(rawMinutes / 15) * 15
    if (roundedMinutes <= 0) return { error: 'Invalid duration after rounding' }

    const workTypeId = entryWorkTypeId
    const workTypeName = preloadedWorkTypeName

    const { data, error } = await supabase
      .from('oj_entries')
      .update({
        vendor_id: parsed.data.vendor_id,
        project_id: projectResolution.projectId,
        entry_type: 'time',
        entry_date: parsed.data.entry_date,
        start_at: existing.start_at ?? null,
        end_at: existing.end_at ?? null,
        duration_minutes_raw: rawMinutes,
        duration_minutes_rounded: roundedMinutes,
        miles: null,
        amount_ex_vat_snapshot: null,
        work_type_id: workTypeId,
        work_type_name_snapshot: workTypeName,
        description: parsed.data.description ?? null,
        internal_notes: parsed.data.internal_notes ?? null,
        billable: parsed.data.billable ?? true,
        hourly_rate_ex_vat_snapshot: settings.hourly_rate_ex_vat,
        vat_rate_snapshot: settings.vat_rate,
        mileage_rate_snapshot: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', parsed.data.id)
      // Only while it is still in the state we checked, so the billing run cannot be raced.
      .eq('status', existing.status)
      .select('*')
      .maybeSingle()

    if (error) return { error: error.message }
    if (!data) return { error: ENTRY_CHANGED_MESSAGE }

    await logAuditEvent({
      user_id: user?.id,
      user_email: user?.email,
      operation_type: 'update',
      resource_type: 'oj_entry',
      resource_id: parsed.data.id,
      operation_status: 'success',
      new_values: { entry_type: 'time', duration_minutes_rounded: roundedMinutes },
    })

    return buildUpdateEntryResult({ entry: data, revisableInvoice, user })
  }

  // one_off
  if (parsed.data.entry_type === 'one_off') {
    if (typeof parsed.data.amount_ex_vat !== 'number' || !Number.isFinite(parsed.data.amount_ex_vat) || parsed.data.amount_ex_vat <= 0) {
      return { error: 'Amount must be greater than 0' }
    }

    const { data, error } = await supabase
      .from('oj_entries')
      .update({
        vendor_id: parsed.data.vendor_id,
        project_id: projectResolution.projectId,
        entry_type: 'one_off',
        entry_date: parsed.data.entry_date,
        start_at: null,
        end_at: null,
        duration_minutes_raw: null,
        duration_minutes_rounded: null,
        miles: null,
        work_type_id: null,
        work_type_name_snapshot: null,
        amount_ex_vat_snapshot: parsed.data.amount_ex_vat,
        description: parsed.data.description ?? null,
        internal_notes: parsed.data.internal_notes ?? null,
        billable: parsed.data.billable ?? true,
        hourly_rate_ex_vat_snapshot: null,
        vat_rate_snapshot: settings.vat_rate,
        mileage_rate_snapshot: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', parsed.data.id)
      // Only while it is still in the state we checked, so the billing run cannot be raced.
      .eq('status', existing.status)
      .select('*')
      .maybeSingle()

    if (error) return { error: error.message }
    if (!data) return { error: ENTRY_CHANGED_MESSAGE }

    await logAuditEvent({
      user_id: user?.id,
      user_email: user?.email,
      operation_type: 'update',
      resource_type: 'oj_entry',
      resource_id: parsed.data.id,
      operation_status: 'success',
      new_values: { entry_type: 'one_off', amount_ex_vat_snapshot: parsed.data.amount_ex_vat },
    })

    return buildUpdateEntryResult({ entry: data, revisableInvoice, user })
  }

  // mileage
  if (typeof parsed.data.miles !== 'number' || !Number.isFinite(parsed.data.miles) || parsed.data.miles <= 0) {
    return { error: 'Miles must be greater than 0' }
  }

  const { data, error } = await supabase
    .from('oj_entries')
    .update({
      vendor_id: parsed.data.vendor_id,
      project_id: projectResolution.projectId,
      entry_type: 'mileage',
      entry_date: parsed.data.entry_date,
      start_at: null,
      end_at: null,
      duration_minutes_raw: null,
      duration_minutes_rounded: null,
      miles: parsed.data.miles,
      work_type_id: null,
      work_type_name_snapshot: null,
      amount_ex_vat_snapshot: null,
      description: parsed.data.description ?? null,
      internal_notes: parsed.data.internal_notes ?? null,
      billable: parsed.data.billable ?? true,
      hourly_rate_ex_vat_snapshot: null,
      mileage_rate_snapshot: settings.mileage_rate,
      vat_rate_snapshot: settings.vat_rate,
      updated_at: new Date().toISOString(),
    })
    .eq('id', parsed.data.id)
    // Only while it is still in the state we checked, so the billing run cannot be raced.
    .eq('status', existing.status)
    .select('*')
    .maybeSingle()

  if (error) return { error: error.message }
  if (!data) return { error: ENTRY_CHANGED_MESSAGE }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'update',
    resource_type: 'oj_entry',
    resource_id: parsed.data.id,
    operation_status: 'success',
    new_values: { entry_type: 'mileage', miles: parsed.data.miles },
  })

  return buildUpdateEntryResult({ entry: data, revisableInvoice, user })
}

export async function deleteEntry(formData: FormData) {
  const hasPermission = await checkUserPermission('oj_projects', 'delete')
  if (!hasPermission) return { error: 'You do not have permission to delete entries' }

  const id = String(formData.get('id') || '')
  if (!id) return { error: 'Entry ID is required' }

  // L16: Validate UUID format before using in DB query
  if (!z.string().uuid().safeParse(id).success) return { error: 'Invalid entry ID' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const { data: entry, error: fetchError } = await supabase
    .from('oj_entries')
    .select('id, status, entry_type, entry_date, invoice_id, vendor_id, project_id')
    .eq('id', id)
    .single()

  if (fetchError || !entry) return { error: fetchError?.message || 'Entry not found' }
  let revisableInvoice: RevisableLinkedInvoice | null = null
  if (entry.status !== 'unbilled') {
    if (!['billed', 'billing_pending'].includes(String(entry.status))) {
      return { error: 'Only unbilled or unpaid invoiced entries can be deleted' }
    }

    const invoiceCheck = await getLinkedInvoiceForRevision({
      invoiceId: entry.invoice_id,
      vendorId: entry.vendor_id,
    })
    if ('error' in invoiceCheck) return { error: invoiceCheck.error }
    revisableInvoice = invoiceCheck.invoice
  }

  const { data: deletedEntry, error } = await supabase
    .from('oj_entries')
    .delete()
    .eq('id', id)
    // Only while it is still in the state we checked, so the billing run cannot be raced.
    .eq('status', entry.status)
    .select('id')
    .maybeSingle()

  if (error) return { error: error.message }
  if (!deletedEntry) return { error: ENTRY_CHANGED_MESSAGE }

  await logAuditEvent({
    user_id: user?.id,
    user_email: user?.email,
    operation_type: 'delete',
    resource_type: 'oj_entry',
    resource_id: id,
    operation_status: 'success',
  })

  return buildDeleteEntryResult({ entry: deletedEntry, projectId: entry.project_id, revisableInvoice, user })
}
