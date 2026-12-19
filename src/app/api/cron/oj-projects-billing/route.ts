import { getFinalRecurringCoverage } from '@/lib/oj-projects/recurring-proration'
import { NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import { applyStatementCapTopUp } from '@/lib/oj-projects/statement-cap'
import { getEntryCharge, getRecurringCharge, mileageLineAmounts, mileageVatRate } from '@/lib/oj-projects/charges'
import { isGraphConfigured, sendInvoiceEmail } from '@/lib/microsoft-graph'
import { resolveVendorInvoiceRecipients } from '@/lib/invoice-recipients'
import { generateOjTimesheetPDF } from '@/lib/oj-timesheet'
import { formatInTimeZone } from 'date-fns-tz'
import type { InvoiceWithDetails } from '@/types/invoices'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim
} from '@/lib/api/idempotency'
import { sendBillingRunAlert } from '@/lib/oj-projects/billing-alerts'
import { DEFAULT_HOURLY_RATE_EX_VAT, DEFAULT_MILEAGE_RATE, resolveRate } from '@/lib/oj-projects/rates'
import {
  buildLastChargedPeriodStarts,
  buildRecurringChargeDescription,
  getRecurringChargePeriod,
} from '@/lib/oj-projects/recurring-periods'
import { isInvoiceGoneForBilling, shouldSkipConcurrentBillingRun } from '@/lib/oj-projects/billing-run-guard'
import { OJ_NOT_OWED_INVOICE_STATUS_FILTER, sumOwedInvoiceBalance } from '@/lib/oj-projects/outstanding-balance'
import { decideBillingPass } from '@/lib/oj-projects/billing-pass'
import {
  finishBillingPass,
  loadBillingPassRecord,
  reportUnfinishedBillingPass,
  startBillingPass,
  type BillingPassRecord,
} from '@/lib/oj-projects/billing-pass-record'
import {
  buildOjMonthlyInvoiceEmail,
  OJ_NOTES_MILEAGE_HEADING,
  OJ_NOTES_STATEMENT_HEADING,
  OJ_NOTES_TIME_HEADING,
} from '@/lib/oj-projects/billing-email'
import { buildInvoiceSentUpdate } from '@/lib/invoices/delivery-state'
import { invoiceBalanceDue } from '@/lib/invoices/balance'
import { resolveInvoiceGreetingName } from '@/lib/invoices/greeting'
import { reportCronFailure } from '@/lib/cron/alerting'
import { DEFAULT_PAYMENT_TERMS_DAYS } from '@/lib/vendors/paymentTerms'
import { settleWrite } from '@/lib/supabase/settle-write'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const LONDON_TZ = 'Europe/London'
const OJ_INVOICE_NOTES_MAX_CHARS = 8000
const OJ_TIMESHEET_MARKER = 'OJ_TIMESHEET_ATTACHMENT=1'

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function toIsoDateUtc(date: Date) {
  return date.toISOString().slice(0, 10)
}

function moneyIncVat(exVat: number, vatRate: number) {
  const safeExVat = Number.isFinite(exVat) ? exVat : 0
  const safeVatRate = Number.isFinite(vatRate) ? vatRate : 0
  const vat = roundMoney(safeExVat * (safeVatRate / 100))
  return roundMoney(safeExVat + vat)
}

function formatCurrency(amount: number) {
  return `£${roundMoney(amount).toFixed(2)}`
}

function parseIsoDateUtc(dateIso: string) {
  const [y, m, d] = dateIso.split('-').map((v) => Number.parseInt(v, 10))
  return new Date(Date.UTC(y, m - 1, d))
}

function addMonthsUtc(date: Date, months: number) {
  const dt = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
  dt.setUTCMonth(dt.getUTCMonth() + months)
  return dt
}

function addMinutes(date: Date, minutes: number) {
  return new Date(date.getTime() + minutes * 60 * 1000)
}

function formatMonthLabel(date: Date) {
  return formatInTimeZone(date, LONDON_TZ, 'MMM yyyy')
}

function getProjectLabel(project: any) {
  if (!project) return 'Project'
  const code = project?.project_code ? String(project.project_code) : ''
  const name = project?.project_name ? String(project.project_name) : ''
  if (code && name) return `${code}: ${name}`
  return code || name || 'Project'
}

function formatPeriodLabel(periodYyyymm: string | null | undefined) {
  const raw = String(periodYyyymm || '')
  // Quarterly: 2026-Q1 → Q1 2026
  const qMatch = raw.match(/^(\d{4})-Q(\d)$/)
  if (qMatch) return `Q${qMatch[2]} ${qMatch[1]}`
  // Annual: 2026 → 2026
  const yMatch = raw.match(/^\d{4}$/)
  if (yMatch) return raw
  // Monthly: 2026-04 → 2026-04
  const mMatch = raw.match(/^\d{4}-\d{2}/)
  return mMatch ? mMatch[0] : raw
}

function toLondonTimeHm(iso: string | null) {
  if (!iso) return ''
  try {
    return new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: LONDON_TZ,
    }).format(new Date(iso))
  } catch {
    return ''
  }
}

function addDaysIsoDate(dateIso: string, days: number) {
  const [y, m, d] = dateIso.split('-').map((v) => Number.parseInt(v, 10))
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + days)
  return dt.toISOString().slice(0, 10)
}

async function updateBillingRunById(
  supabase: any,
  billingRunId: string,
  patch: Record<string, unknown>
) {
  const { data: updatedBillingRun, error: updateError } = await supabase
    .from('oj_billing_runs')
    .update(patch)
    .eq('id', billingRunId)
    .select('id')
    .maybeSingle()

  if (updateError) {
    throw new Error(updateError.message || `Failed to update billing run ${billingRunId}`)
  }

  if (!updatedBillingRun) {
    throw new Error(`Billing run not found while updating status: ${billingRunId}`)
  }
}

/**
 * Closes out billing runs from earlier months that left rows locked.
 *
 * A run locks its entries and charges at 'billing_pending', and the main loop
 * only ever looks at the current month, so without this those rows are stranded
 * forever: nothing bills them (every eligibility query wants 'unbilled') and
 * nothing settles them (the invoice-paid trigger only touches 'billed').
 *
 * This is driven off the LOCKED ROWS, not the run's status. Every failure path
 * in this route stamps run_finished_at alongside status 'failed' while leaving
 * rows locked, so selecting on run state would miss exactly the common cases
 * and only catch a hard process kill.
 *
 * If an invoice covers the run, the locked rows are settled against it. If none
 * does, they are released back to unbilled so the current run picks them up.
 * A run whose invoice is still a draft is left alone and reported, because
 * releasing its rows would duplicate that draft.
 */
/**
 * Settles or releases rows sitting at billing_pending with no billing run.
 *
 * Only the reissue and replacement RPCs produce this shape: they attach rows to
 * a new invoice and null the run link. The row's own invoice is therefore the
 * only authority on what should happen to it.
 *
 * A draft is left alone and reported: the invoice may simply not have been sent
 * yet, and releasing its rows would leave the draft billing work that is once
 * again queued for the next run.
 */
async function recoverRunlessLockedRows(
  supabase: ReturnType<typeof createAdminClient>,
  lockedRows: Array<{ billing_run_id?: unknown; invoice_id?: unknown }>,
  summary: { orphan_settled: number; orphan_released: number; orphan_needs_review: string[] }
) {
  const TABLES = ['oj_entries', 'oj_recurring_charge_instances'] as const

  const runlessRows = lockedRows.filter((row) => !row?.billing_run_id)
  if (runlessRows.length === 0) return

  const invoiceIds = new Set<string>()
  let hasInvoicelessRows = false
  for (const row of runlessRows) {
    if (row?.invoice_id) invoiceIds.add(String(row.invoice_id))
    else hasInvoicelessRows = true
  }

  // Locked, no run, no invoice: nothing can ever claim these, so free them.
  if (hasInvoicelessRows) {
    const nowIso = new Date().toISOString()
    for (const table of TABLES) {
      await throwOnMutationError(
        supabase
          .from(table)
          .update({ status: 'unbilled', billing_run_id: null, billed_at: null, paid_at: null, updated_at: nowIso })
          .is('billing_run_id', null)
          .is('invoice_id', null)
          .eq('status', 'billing_pending'),
        `Failed to release run-less, invoice-less locked ${table} rows`
      )
    }
    summary.orphan_released++
  }

  if (invoiceIds.size === 0) return

  const { data: invoices, error: invoicesError } = await supabase
    .from('invoices')
    .select('id, status, deleted_at')
    .in('id', [...invoiceIds])
    .limit(1000)
  if (invoicesError) throw new Error(invoicesError.message)

  const invoiceById = new Map(
    (invoices || []).map((invoice: any) => [String(invoice.id), invoice])
  )

  for (const invoiceId of invoiceIds) {
    const nowIso = new Date().toISOString()
    const invoice = invoiceById.get(invoiceId)
    const invoiceStatus = invoice && !invoice.deleted_at ? String(invoice.status || '') : ''

    if (invoiceStatus === 'draft') {
      summary.orphan_needs_review.push(invoiceId)
      continue
    }

    const settles = ['sent', 'paid', 'overdue', 'partially_paid'].includes(invoiceStatus)
    const patch = settles
      ? invoiceStatus === 'paid'
        ? { status: 'paid', billed_at: nowIso, paid_at: nowIso, updated_at: nowIso }
        : { status: 'billed', billed_at: nowIso, updated_at: nowIso }
      // Void, soft-deleted, or vanished: the work was never charged, so put it
      // back in the queue and cut the link to a bill that will never be paid.
      : { status: 'unbilled', invoice_id: null, billed_at: null, paid_at: null, updated_at: nowIso }

    for (const table of TABLES) {
      await throwOnMutationError(
        supabase
          .from(table)
          .update(patch)
          .eq('invoice_id', invoiceId)
          .is('billing_run_id', null)
          .eq('status', 'billing_pending'),
        `Failed to recover run-less locked ${table} rows for invoice ${invoiceId}`
      )
    }

    if (settles) summary.orphan_settled++
    else summary.orphan_released++
  }
}

async function recoverUnfinishedBillingRuns(
  supabase: ReturnType<typeof createAdminClient>,
  currentPeriodYyyymm: string
) {
  const summary = {
    settled: 0,
    released: 0,
    needs_review: [] as string[],
    orphan_settled: 0,
    orphan_released: 0,
    orphan_needs_review: [] as string[],
  }

  // Find the runs that still own locked rows, from either table.
  const [lockedEntries, lockedInstances] = await Promise.all([
    supabase
      .from('oj_entries')
      .select('billing_run_id, invoice_id')
      .eq('status', 'billing_pending')
      .limit(10000),
    supabase
      .from('oj_recurring_charge_instances')
      .select('billing_run_id, invoice_id')
      .eq('status', 'billing_pending')
      .limit(10000),
  ])
  if (lockedEntries.error) throw new Error(lockedEntries.error.message)
  if (lockedInstances.error) throw new Error(lockedInstances.error.message)

  const allLockedRows = [...(lockedEntries.data || []), ...(lockedInstances.data || [])]

  const lockedRunIds = new Set<string>()
  for (const row of allLockedRows) {
    if (row?.billing_run_id) lockedRunIds.add(String(row.billing_run_id))
  }

  // Rows locked with NO run at all. A reissue or replacement deliberately clears
  // billing_run_id, so these can never be reached through oj_billing_runs and
  // used to sit at billing_pending forever: no eligibility query wants them
  // (they all ask for 'unbilled') and the invoice-paid trigger skips them (it
  // only settles 'billed'). They are recovered against their own invoice.
  await recoverRunlessLockedRows(supabase, allLockedRows, summary)

  if (lockedRunIds.size === 0) return summary

  const { data: staleRuns, error: staleRunsError } = await supabase
    .from('oj_billing_runs')
    .select('id, vendor_id, period_yyyymm, invoice_id, status')
    .in('id', [...lockedRunIds])
    .lt('period_yyyymm', currentPeriodYyyymm)
    .limit(1000)

  if (staleRunsError) throw new Error(staleRunsError.message)

  for (const run of staleRuns || []) {
    const nowIso = new Date().toISOString()
    let invoiceStatus = ''
    let coveringInvoiceId: string | null = run.invoice_id ? String(run.invoice_id) : null

    // A run can crash between creating its invoice and persisting the linkage,
    // so an unlinked run may still have an invoice. The main loop already does
    // this lookup; recovery must too, or it would release invoiced rows and
    // bill the client a second time for the same work.
    if (!coveringInvoiceId) {
      const { data: orphanInvoice, error: orphanError } = await supabase
        .from('invoices')
        .select('id, status')
        .eq('vendor_id', run.vendor_id)
        .eq('reference', `OJ Projects ${run.period_yyyymm}`)
        .ilike('internal_notes', `%${run.id}%`)
        .is('deleted_at', null)
        .maybeSingle()
      if (orphanError) throw new Error(orphanError.message)
      if (orphanInvoice?.id) {
        coveringInvoiceId = String(orphanInvoice.id)
        invoiceStatus = String(orphanInvoice.status || '')
      }
    }

    if (coveringInvoiceId && !invoiceStatus) {
      const { data: invoice, error: invoiceError } = await supabase
        .from('invoices')
        .select('id, status')
        .eq('id', coveringInvoiceId)
        .maybeSingle()
      if (invoiceError) throw new Error(invoiceError.message)
      invoiceStatus = String(invoice?.status || '')
      if (!invoice) coveringInvoiceId = null
    }

    if (invoiceStatus === 'draft') {
      summary.needs_review.push(String(run.id))
      continue
    }

    if (['sent', 'paid', 'overdue', 'partially_paid'].includes(invoiceStatus)) {
      const settlePayload =
        invoiceStatus === 'paid'
          ? { status: 'paid', invoice_id: coveringInvoiceId, billed_at: nowIso, paid_at: nowIso, updated_at: nowIso }
          : { status: 'billed', invoice_id: coveringInvoiceId, billed_at: nowIso, updated_at: nowIso }

      await throwOnMutationError(
        supabase.from('oj_entries').update(settlePayload).eq('billing_run_id', run.id).eq('status', 'billing_pending'),
        `Failed to settle stranded OJ entries for billing run ${run.id}`
      )
      await throwOnMutationError(
        supabase
          .from('oj_recurring_charge_instances')
          .update(settlePayload)
          .eq('billing_run_id', run.id)
          .eq('status', 'billing_pending'),
        `Failed to settle stranded OJ recurring instances for billing run ${run.id}`
      )
      await updateBillingRunById(supabase, run.id, {
        status: 'sent',
        error_message: null,
        // Persist the linkage when we recovered it from internal_notes.
        invoice_id: coveringInvoiceId,
        run_finished_at: nowIso,
        updated_at: nowIso,
      })
      summary.settled++
      continue
    }

    const releasePayload = { status: 'unbilled', billing_run_id: null, updated_at: nowIso }
    await throwOnMutationError(
      supabase.from('oj_entries').update(releasePayload).eq('billing_run_id', run.id).eq('status', 'billing_pending'),
      `Failed to release stranded OJ entries for billing run ${run.id}`
    )
    await throwOnMutationError(
      supabase
        .from('oj_recurring_charge_instances')
        .update(releasePayload)
        .eq('billing_run_id', run.id)
        .eq('status', 'billing_pending'),
      `Failed to release stranded OJ recurring instances for billing run ${run.id}`
    )
    await updateBillingRunById(supabase, run.id, {
      status: 'failed',
      error_message: 'Unfinished run from an earlier period; its items were released for reprocessing',
      run_finished_at: nowIso,
      updated_at: nowIso,
    })
    summary.released++
  }

  return summary
}

async function throwOnMutationError(
  mutation: any,
  context: string
) {
  const { error } = await mutation as { error?: { message?: string } | null }
  if (error) {
    throw new Error(error.message || context)
  }
}

async function lockRowsForBillingRunOrThrow(input: {
  supabase: any
  table: 'oj_entries' | 'oj_recurring_charge_instances'
  ids: string[]
  billingRunId: string
  context: string
}) {
  const uniqueIds = Array.from(new Set((input.ids || []).map((id) => String(id))))
  if (uniqueIds.length === 0) {
    return
  }

  let lockQuery = input.supabase
    .from(input.table)
    .update({
      status: 'billing_pending',
      billing_run_id: input.billingRunId,
      updated_at: new Date().toISOString(),
    })
    .in('id', uniqueIds)
    .eq('status', 'unbilled')

  if (input.table === 'oj_entries') {
    lockQuery = lockQuery.eq('billable', true)
  }

  const { data: lockedRows, count: lockedCount, error: lockError } = await lockQuery
    .select('id', { count: 'exact' })

  if (lockError) {
    throw new Error(lockError.message || input.context)
  }

  const effectiveLockedCount = lockedCount ?? (lockedRows?.length ?? 0)
  if (effectiveLockedCount !== uniqueIds.length) {
    const lockedIdSet = new Set((lockedRows || []).map((row: any) => String(row.id)))
    const missingIds = uniqueIds.filter((id) => !lockedIdSet.has(id))
    const sampleMissing = missingIds.slice(0, 5).join(', ')
    const missingSuffix = sampleMissing
      ? ` Missing ids: ${sampleMissing}${missingIds.length > 5 ? ', ...' : ''}`
      : ''

    throw new Error(
      `${input.context} Locked ${effectiveLockedCount}/${uniqueIds.length} rows.${missingSuffix}`
    )
  }
}

async function updateSelectedRowsByIdsOrThrow(input: {
  supabase: any
  table: 'oj_entries' | 'oj_recurring_charge_instances'
  ids: string[]
  patch: Record<string, unknown>
  context: string
  expectedStatus?: string
  billingRunId?: string
  requireBillable?: boolean
}) {
  const uniqueIds = Array.from(new Set((input.ids || []).map((id) => String(id))))
  if (uniqueIds.length === 0) {
    return
  }

  let query = input.supabase
    .from(input.table)
    .update(input.patch)
    .in('id', uniqueIds)

  if (input.expectedStatus) {
    query = query.eq('status', input.expectedStatus)
  }

  if (input.billingRunId) {
    query = query.eq('billing_run_id', input.billingRunId)
  }

  if (input.table === 'oj_entries' && input.requireBillable) {
    query = query.eq('billable', true)
  }

  const { data: updatedRows, count: updatedCount, error: updateError } = await query
    .select('id', { count: 'exact' })

  if (updateError) {
    throw new Error(updateError.message || input.context)
  }

  const effectiveUpdatedCount = updatedCount ?? (updatedRows?.length ?? 0)
  if (effectiveUpdatedCount !== uniqueIds.length) {
    const updatedIdSet = new Set((updatedRows || []).map((row: any) => String(row.id)))
    const missingIds = uniqueIds.filter((id) => !updatedIdSet.has(id))
    const sampleMissing = missingIds.slice(0, 5).join(', ')
    const missingSuffix = sampleMissing
      ? ` Missing ids: ${sampleMissing}${missingIds.length > 5 ? ', ...' : ''}`
      : ''

    throw new Error(
      `${input.context} Updated ${effectiveUpdatedCount}/${uniqueIds.length} rows.${missingSuffix}`
    )
  }
}

function getPreviousMonthPeriod(now: Date) {
  const year = Number(formatInTimeZone(now, LONDON_TZ, 'yyyy'))
  const month1 = Number(formatInTimeZone(now, LONDON_TZ, 'MM')) // 1..12 (current month)
  const currentMonthIndex = month1 - 1 // 0..11

  const prevMonthEndUtc = new Date(Date.UTC(year, currentMonthIndex, 0))
  const prevMonthStartUtc = new Date(Date.UTC(year, currentMonthIndex - 1, 1))

  return {
    period_start: toIsoDateUtc(prevMonthStartUtc),
    period_end: toIsoDateUtc(prevMonthEndUtc),
    period_yyyymm: formatInTimeZone(prevMonthEndUtc, LONDON_TZ, 'yyyy-MM'),
  }
}

/**
 * Loads the last period each recurring charge was billed under, so quarterly
 * and annual charges can be scheduled from their own anniversary rather than a
 * fixed calendar date. See @/lib/oj-projects/recurring-periods.
 */
async function loadLastChargedPeriodStarts(
  supabase: ReturnType<typeof createAdminClient>,
  vendorId: string,
  currentPeriodStart: string
) {
  const { data, error } = await supabase
    .from('oj_recurring_charge_instances')
    .select('recurring_charge_id, period_start')
    .eq('vendor_id', vendorId)
    .lt('period_start', currentPeriodStart)
    .order('period_start', { ascending: false })
    .limit(10000)

  if (error) throw new Error(error.message)
  return buildLastChargedPeriodStarts(data, currentPeriodStart)
}

function buildInvoiceNotes(input: {
  period_start: string
  period_end: string
  selectedTimeEntries: any[]
  selectedMileageEntries: any[]
  selectedOneOffEntries?: any[]
  includeEntryDetails: boolean
  billingMode: 'full' | 'cap'
  capIncVat: number | null
  carriedForwardIncVat: number | null
  carriedForwardRecurringInstances?: any[]
  carriedForwardMileageEntries?: any[]
  carriedForwardTimeEntries?: any[]
  carriedForwardOneOffEntries?: any[]
  /**
   * The client's billing settings, so the carry-forward figures below fall back
   * exactly as the billing engine does. Without it a null rate or VAT snapshot
   * silently values carried-forward work at zero on a customer-facing note.
   */
  settings?: any
}) {
  const lines: string[] = []
  lines.push(`OJ Projects timesheet`)
  lines.push(`Billing month: ${input.period_start} to ${input.period_end}`)
  lines.push(`Includes unbilled billable work up to ${input.period_end} (older items may appear if previously unbilled).`)
  lines.push(`Rounding: time is rounded up to 15 minutes per entry`)

  const getWorkTypeLabel = (e: any) => String(e.work_type_name_snapshot || e.work_type?.name || 'Unspecified')

  // Invoice-wide work type totals
  const invoiceWorkTypeTotals = new Map<string, number>()
  for (const e of input.selectedTimeEntries || []) {
    const minutes = Number(e.duration_minutes_rounded || 0)
    if (minutes <= 0) continue
    const label = getWorkTypeLabel(e)
    invoiceWorkTypeTotals.set(label, (invoiceWorkTypeTotals.get(label) || 0) + minutes)
  }

  if (invoiceWorkTypeTotals.size > 0) {
    lines.push('')
    lines.push('Work type totals (invoice)')
    for (const [label, minutes] of invoiceWorkTypeTotals) {
      lines.push(`- ${label}: ${(minutes / 60).toFixed(2)}h`)
    }
  }

  // Time by project → work type → entry
  const timeByProject = new Map<string, { projectLabel: string; entries: any[] }>()
  for (const e of input.selectedTimeEntries || []) {
    const projectLabel = e?.project?.project_code
      ? `${e.project.project_code}: ${e.project.project_name || 'Project'}`
      : e?.project?.project_name || 'Project'
    const key = String(e.project_id)
    const bucket = timeByProject.get(key) || { projectLabel, entries: [] as any[] }
    bucket.entries.push(e)
    timeByProject.set(key, bucket)
  }

  if (timeByProject.size > 0) {
    lines.push('')
    lines.push(OJ_NOTES_TIME_HEADING)
    for (const [, bucket] of timeByProject) {
      lines.push(`- ${bucket.projectLabel}`)

      const workTypeTotals = new Map<string, number>()
      let projectMinutes = 0
      for (const e of bucket.entries) {
        const minutes = Number(e.duration_minutes_rounded || 0)
        projectMinutes += minutes
        workTypeTotals.set(getWorkTypeLabel(e), (workTypeTotals.get(getWorkTypeLabel(e)) || 0) + minutes)
      }

      const projectHours = projectMinutes / 60
      lines.push(`  Total: ${projectHours.toFixed(2)} hours`)

      if (workTypeTotals.size > 0) {
        lines.push(`  Work types:`)
        for (const [name, minutes] of workTypeTotals) {
          lines.push(`    - ${name}: ${(minutes / 60).toFixed(2)}h`)
        }
      }

      if (input.includeEntryDetails) {
        lines.push(`  Entries:`)
        for (const e of bucket.entries) {
          const hours = Number(e.duration_minutes_rounded || 0) / 60
          const workType = getWorkTypeLabel(e)
          const desc = e.description ? String(e.description).replace(/\s+/g, ' ').trim() : ''

          if (e.start_at) {
            const start = toLondonTimeHm(e.start_at) || ''
            const end = toLondonTimeHm(e.end_at) || ''
            lines.push(`    - ${e.entry_date} ${start}–${end} (${hours.toFixed(2)}h) [${workType}]${desc ? ` ${desc}` : ''}`)
          } else {
            lines.push(`    - ${e.entry_date} (${hours.toFixed(2)}h) [${workType}]${desc ? ` ${desc}` : ''}`)
          }
        }
      } else {
        lines.push(`  Entries: ${bucket.entries.length}`)
      }
    }
  }

  if ((input.selectedMileageEntries?.length ?? 0) > 0) {
    lines.push('')
    lines.push(OJ_NOTES_MILEAGE_HEADING)
    if (input.includeEntryDetails) {
      for (const e of input.selectedMileageEntries) {
        const miles = Number(e.miles || 0)
        const desc = e.description ? String(e.description).replace(/\s+/g, ' ').trim() : ''
        const projectLabel = e?.project?.project_code
          ? `${e.project.project_code}: ${e.project.project_name || 'Project'}`
          : e?.project?.project_name || 'Project'
        lines.push(`- ${e.entry_date} • ${projectLabel} • ${miles.toFixed(2)} miles${desc ? ` • ${desc}` : ''}`)
      }
    } else {
      const byProject = new Map<string, number>()
      let totalMiles = 0
      for (const e of input.selectedMileageEntries) {
        const miles = Number(e.miles || 0)
        totalMiles += miles
        const projectLabel = e?.project?.project_code
          ? `${e.project.project_code}: ${e.project.project_name || 'Project'}`
          : e?.project?.project_name || 'Project'
        byProject.set(projectLabel, (byProject.get(projectLabel) || 0) + miles)
      }
      lines.push(`Total: ${totalMiles.toFixed(2)} miles`)
      for (const [projectLabel, miles] of byProject) {
        lines.push(`- ${projectLabel}: ${miles.toFixed(2)} miles`)
      }
    }
  }

  if ((input.selectedOneOffEntries?.length ?? 0) > 0) {
    lines.push('')
    lines.push('One-off charges')
    for (const e of input.selectedOneOffEntries!) {
      const exVat = Number(e.amount_ex_vat_snapshot || 0)
      const projectLabel = e?.project?.project_code
        ? `${e.project.project_code}: ${e.project.project_name || 'Project'}`
        : e?.project?.project_name || 'Project'
      const desc = e.description ? String(e.description).replace(/\s+/g, ' ').trim() : ''
      lines.push(`- ${e.entry_date} • ${projectLabel} • £${exVat.toFixed(2)} ex VAT${desc ? ` • ${desc}` : ''}`)
    }
  }

  if (input.billingMode === 'cap') {
    lines.push('')
    lines.push(`Billing mode: Monthly cap`)
    if (input.capIncVat != null) lines.push(`Cap (inc VAT): £${input.capIncVat.toFixed(2)}`)

    if (input.carriedForwardIncVat != null) {
      lines.push('')
      lines.push(`Carried forward / not billed yet`)
      lines.push(`Total (inc VAT): £${input.carriedForwardIncVat.toFixed(2)}`)

      const cfRecurring = input.carriedForwardRecurringInstances || []
      const cfMileage = input.carriedForwardMileageEntries || []
      const cfTime = input.carriedForwardTimeEntries || []
      const cfOneOff = input.carriedForwardOneOffEntries || []

      if (cfRecurring.length + cfMileage.length + cfTime.length + cfOneOff.length > 0) {
        // These four totals must agree with what the next billing run will
        // actually charge, so they go through the same helpers the engine uses
        // rather than re-deriving the maths with different fallbacks.
        const recurringIncVat = cfRecurring.reduce(
          (acc: number, c: any) => acc + getRecurringCharge(c).incVat,
          0
        )

        const mileageMiles = cfMileage.reduce((acc: number, e: any) => acc + Number(e.miles || 0), 0)
        const mileageIncVat = cfMileage.reduce(
          (acc: number, e: any) => acc + getEntryCharge(e, input.settings).incVat,
          0
        )

        const timeMinutes = cfTime.reduce((acc: number, e: any) => acc + Number(e.duration_minutes_rounded || 0), 0)
        const timeIncVat = cfTime.reduce(
          (acc: number, e: any) => acc + getEntryCharge(e, input.settings).incVat,
          0
        )

        const oneOffIncVat = cfOneOff.reduce(
          (acc: number, e: any) => acc + getEntryCharge(e, input.settings).incVat,
          0
        )

        if (cfRecurring.length > 0) lines.push(`- Recurring charges: £${roundMoney(recurringIncVat).toFixed(2)} (${cfRecurring.length} items)`)
        if (cfOneOff.length > 0) lines.push(`- One-off charges: £${roundMoney(oneOffIncVat).toFixed(2)} (${cfOneOff.length} items)`)
        if (cfMileage.length > 0) lines.push(`- Mileage: £${roundMoney(mileageIncVat).toFixed(2)} (${mileageMiles.toFixed(2)} miles)`)
        if (cfTime.length > 0) lines.push(`- Time: £${roundMoney(timeIncVat).toFixed(2)} (${(timeMinutes / 60).toFixed(2)} hours)`)
      }
    }
  }

  return lines.join('\n')
}

function isRecurringInstanceActive(instance: any) {
  return instance?.recurring_charge?.is_active !== false
}

function computeTimeCharge(rate: number, vatRate: number, minutes: number) {
  const exVat = roundMoney((minutes / 60) * rate)
  const incVat = moneyIncVat(exVat, vatRate)
  return { exVat, incVat }
}

function computePartialExVatForHeadroom(headroomIncVat: number, vatRate: number) {
  const safeHeadroom = roundMoney(Number(headroomIncVat) || 0)
  if (!Number.isFinite(safeHeadroom) || safeHeadroom <= 0) return null
  const divisor = 1 + vatRate / 100
  if (!Number.isFinite(divisor) || divisor <= 0) return null
  let exVat = roundMoney(safeHeadroom / divisor)
  if (exVat <= 0) return null
  let incVat = moneyIncVat(exVat, vatRate)
  let guard = 0
  while (exVat > 0 && incVat - safeHeadroom > 0.009 && guard < 500) {
    exVat = roundMoney(exVat - 0.01)
    incVat = moneyIncVat(exVat, vatRate)
    guard += 1
  }
  if (exVat <= 0) return null
  return { exVat, incVat }
}

function computePartialMinutesForHeadroom(totalMinutes: number, rate: number, vatRate: number, headroomIncVat: number) {
  const safeTotal = Number(totalMinutes || 0)
  const safeRate = Number(rate || 0)
  const safeVat = Number(vatRate || 0)
  const safeHeadroom = roundMoney(Number(headroomIncVat) || 0)
  if (!Number.isFinite(safeTotal) || safeTotal <= 0) return null
  if (!Number.isFinite(safeRate) || safeRate <= 0) return null
  if (!Number.isFinite(safeHeadroom) || safeHeadroom <= 0) return null

  const block = 15
  const maxBlocks = Math.floor(safeTotal / block)
  if (maxBlocks <= 0) return null

  const perMinuteInc = (safeRate * (1 + safeVat / 100)) / 60
  if (!Number.isFinite(perMinuteInc) || perMinuteInc <= 0) return null

  let minutes = Math.floor((safeHeadroom / perMinuteInc) / block) * block
  minutes = Math.min(minutes, maxBlocks * block)
  if (minutes <= 0) return null
  if (minutes >= safeTotal) minutes = safeTotal - block
  if (minutes <= 0) return null

  let { incVat } = computeTimeCharge(safeRate, safeVat, minutes)
  let guard = 0
  while (minutes > 0 && incVat - safeHeadroom > 0.009 && guard < 500) {
    minutes -= block
    if (minutes <= 0) break
    incVat = computeTimeCharge(safeRate, safeVat, minutes).incVat
    guard += 1
  }
  if (minutes <= 0) return null

  const charge = computeTimeCharge(safeRate, safeVat, minutes)
  return { minutes, exVat: charge.exVat, incVat: charge.incVat }
}

function computePartialMilesForHeadroom(totalMiles: number, rate: number, vatRate: number, headroomIncVat: number) {
  const safeMiles = Number(totalMiles || 0)
  const safeRate = Number(rate || 0)
  const safeHeadroom = roundMoney(Number(headroomIncVat) || 0)
  if (!Number.isFinite(safeMiles) || safeMiles <= 0) return null
  if (!Number.isFinite(safeRate) || safeRate <= 0) return null
  if (!Number.isFinite(safeHeadroom) || safeHeadroom <= 0) return null

  const safeVat = Number.isFinite(Number(vatRate)) ? Number(vatRate) : 0
  const chargeFor = (m: number) => {
    const exVat = roundMoney(m * safeRate)
    return { exVat, incVat: moneyIncVat(exVat, safeVat) }
  }

  let miles = Math.floor((safeHeadroom / (safeRate * (1 + safeVat / 100))) * 100) / 100
  miles = Math.min(miles, roundMoney(safeMiles - 0.01))
  if (miles <= 0) return null

  let charge = chargeFor(miles)
  let guard = 0
  while (miles > 0 && charge.incVat - safeHeadroom > 0.009 && guard < 500) {
    miles = roundMoney(miles - 0.01)
    if (miles <= 0) break
    charge = chargeFor(miles)
    guard += 1
  }
  if (miles <= 0) return null

  return { miles, exVat: charge.exVat, incVat: charge.incVat }
}

function buildEntryInsertPayload(entry: any, overrides: Record<string, any>) {
  return {
    vendor_id: entry.vendor_id,
    // The remainder points back at the half that kept the billed portion. Without
    // it the two rows are identical apart from their duration, and on the client
    // Work Record the pair reads as double billing.
    split_from_entry_id: entry.split_from_entry_id ?? entry.id ?? null,
    project_id: entry.project_id,
    entry_type: entry.entry_type,
    entry_date: entry.entry_date,
    start_at: entry.start_at ?? null,
    end_at: entry.end_at ?? null,
    duration_minutes_raw: entry.duration_minutes_raw ?? null,
    duration_minutes_rounded: entry.duration_minutes_rounded ?? null,
    miles: entry.miles ?? null,
    work_type_id: entry.work_type_id ?? null,
    work_type_name_snapshot: entry.work_type_name_snapshot ?? null,
    description: entry.description ?? null,
    internal_notes: entry.internal_notes ?? null,
    billable: entry.billable ?? true,
    status: 'unbilled',
    billing_run_id: null,
    invoice_id: null,
    billed_at: null,
    paid_at: null,
    hourly_rate_ex_vat_snapshot: entry.hourly_rate_ex_vat_snapshot ?? null,
    vat_rate_snapshot: entry.vat_rate_snapshot ?? null,
    mileage_rate_snapshot: entry.mileage_rate_snapshot ?? null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  }
}

function buildRecurringInstanceInsertPayload(instance: any, overrides: Record<string, any>) {
  return {
    vendor_id: instance.vendor_id,
    recurring_charge_id: instance.recurring_charge_id,
    period_yyyymm: instance.period_yyyymm,
    period_start: instance.period_start,
    period_end: instance.period_end,
    // The remainder of a cap-split charge covers the same span as the parent.
    // Without this it would be NULL and the next invoice would relabel a year's
    // domain renewal as a single month.
    coverage_start: instance.coverage_start ?? instance.period_start,
    coverage_end: instance.coverage_end ?? instance.period_end,
    description_snapshot: instance.description_snapshot,
    amount_ex_vat_snapshot: instance.amount_ex_vat_snapshot,
    vat_rate_snapshot: instance.vat_rate_snapshot,
    sort_order_snapshot: instance.sort_order_snapshot,
    status: 'unbilled',
    billing_run_id: null,
    invoice_id: null,
    billed_at: null,
    paid_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  }
}

function getNextSplitPeriodYyyymm(basePeriod: string, existingPeriods: string[]) {
  const base = formatPeriodLabel(basePeriod)
  if (!base) return `${basePeriod}-S1`
  const prefix = `${base}-S`
  let maxIndex = 0
  for (const period of existingPeriods) {
    const text = String(period || '')
    if (!text.startsWith(prefix)) continue
    const suffix = text.slice(prefix.length)
    const parsed = Number.parseInt(suffix, 10)
    if (Number.isFinite(parsed) && parsed > maxIndex) maxIndex = parsed
  }
  return `${base}-S${maxIndex + 1}`
}

async function splitRecurringInstanceForCap(input: {
  supabase: ReturnType<typeof createAdminClient> | null
  persist: boolean
  headroom: number
  selectedRecurringInstances: any[]
  skippedRecurringInstances: any[]
}) {
  const index = input.skippedRecurringInstances.findIndex((item) => getRecurringCharge(item).incVat > 0)
  if (index < 0) return null

  const candidate = input.skippedRecurringInstances[index]
  const fullCharge = getRecurringCharge(candidate)
  if (fullCharge.incVat <= 0) return null

  const partial = computePartialExVatForHeadroom(input.headroom, fullCharge.vatRate)
  if (!partial) return null
  if (partial.exVat < 0.01) return null

  const remainderExVat = roundMoney(fullCharge.exVat - partial.exVat)
  if (remainderExVat < 0.01) return null

  const nowIso = new Date().toISOString()
  let remainderPeriod = String(candidate.period_yyyymm || '')

  if (input.persist) {
    if (!input.supabase) throw new Error('Supabase client required for split persist')
    const { data: existingPeriods, error: existingError } = await input.supabase
      .from('oj_recurring_charge_instances')
      .select('period_yyyymm')
      .eq('vendor_id', candidate.vendor_id)
      .eq('recurring_charge_id', candidate.recurring_charge_id)
      .limit(10000)
    if (existingError) throw new Error(existingError.message)
    remainderPeriod = getNextSplitPeriodYyyymm(
      String(candidate.period_yyyymm || ''),
      (existingPeriods || []).map((row: any) => String(row.period_yyyymm || ''))
    )
  } else {
    const existingPeriods = [...input.selectedRecurringInstances, ...input.skippedRecurringInstances].map((row: any) =>
      String(row.period_yyyymm || '')
    )
    remainderPeriod = getNextSplitPeriodYyyymm(String(candidate.period_yyyymm || ''), existingPeriods)
  }

  const partialInstance = {
    ...candidate,
    amount_ex_vat_snapshot: partial.exVat,
    updated_at: nowIso,
  }

  let remainderInstance = {
    ...candidate,
    amount_ex_vat_snapshot: remainderExVat,
    period_yyyymm: remainderPeriod,
    status: 'unbilled',
    billing_run_id: null,
    invoice_id: null,
    billed_at: null,
    paid_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  }

  if (input.persist) {
    const { data: updatedRow, error: updateError } = await input.supabase!
      .from('oj_recurring_charge_instances')
      .update({
        amount_ex_vat_snapshot: partial.exVat,
        updated_at: nowIso,
      })
      .eq('id', candidate.id)
      .select('id')
      .maybeSingle()
    if (updateError) throw new Error(updateError.message)
    if (!updatedRow) throw new Error(`Recurring charge instance not found while splitting for cap: ${candidate.id}`)

    const { data: inserted, error: insertError } = await input.supabase!
      .from('oj_recurring_charge_instances')
      .insert(
        buildRecurringInstanceInsertPayload(candidate, {
          amount_ex_vat_snapshot: remainderExVat,
          period_yyyymm: remainderPeriod,
          created_at: nowIso,
          updated_at: nowIso,
        })
      )
      .select('*')
      .single()
    if (insertError) throw new Error(insertError.message)
    remainderInstance = inserted
  }

  input.skippedRecurringInstances.splice(index, 1, remainderInstance)
  input.selectedRecurringInstances.push(partialInstance)

  return { addedIncVat: partial.incVat }
}

async function splitMileageEntryForCap(input: {
  supabase: ReturnType<typeof createAdminClient> | null
  persist: boolean
  headroom: number
  settings: any
  selectedMileageEntries: any[]
  skippedMileageEntries: any[]
}) {
  const index = input.skippedMileageEntries.findIndex((item) => Number(item.miles || 0) > 0)
  if (index < 0) return null

  const candidate = input.skippedMileageEntries[index]
  const totalMiles = Number(candidate.miles || 0)
  if (!Number.isFinite(totalMiles) || totalMiles <= 0) return null

  const rate = resolveRate(candidate.mileage_rate_snapshot, input.settings?.mileage_rate, DEFAULT_MILEAGE_RATE)
  const partial = computePartialMilesForHeadroom(totalMiles, rate, mileageVatRate(candidate), input.headroom)
  if (!partial) return null
  if (partial.miles < 0.01) return null

  const remainderMiles = roundMoney(totalMiles - partial.miles)
  if (remainderMiles < 0.01) return null

  const nowIso = new Date().toISOString()

  const partialEntry = {
    ...candidate,
    miles: partial.miles,
    updated_at: nowIso,
  }

  let remainderEntry = {
    ...candidate,
    miles: remainderMiles,
    status: 'unbilled',
    billing_run_id: null,
    invoice_id: null,
    billed_at: null,
    paid_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  }

  if (input.persist) {
    if (!input.supabase) throw new Error('Supabase client required for split persist')
    const { data: updatedRow, error: updateError } = await input.supabase
      .from('oj_entries')
      .update({
        miles: partial.miles,
        updated_at: nowIso,
      })
      .eq('id', candidate.id)
      .select('id')
      .maybeSingle()
    if (updateError) throw new Error(updateError.message)
    if (!updatedRow) throw new Error(`Mileage entry not found while splitting for cap: ${candidate.id}`)

    const { data: inserted, error: insertError } = await input.supabase
      .from('oj_entries')
      .insert(
        buildEntryInsertPayload(candidate, {
          miles: remainderMiles,
          duration_minutes_raw: null,
          duration_minutes_rounded: null,
          start_at: null,
          end_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        })
      )
      .select('*')
      .single()
    if (insertError) throw new Error(insertError.message)

    remainderEntry = { ...inserted, project: candidate.project, work_type: candidate.work_type }
  }

  input.skippedMileageEntries.splice(index, 1, remainderEntry)
  input.selectedMileageEntries.push(partialEntry)

  return { addedIncVat: partial.incVat }
}

async function splitTimeEntryForCap(input: {
  supabase: ReturnType<typeof createAdminClient> | null
  persist: boolean
  headroom: number
  settings: any
  selectedTimeEntries: any[]
  skippedTimeEntries: any[]
}) {
  const index = input.skippedTimeEntries.findIndex((item) => Number(item.duration_minutes_rounded || 0) > 0)
  if (index < 0) return null

  const candidate = input.skippedTimeEntries[index]
  const totalMinutes = Number(candidate.duration_minutes_rounded || 0)
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return null

  const rate = resolveRate(candidate.hourly_rate_ex_vat_snapshot, input.settings?.hourly_rate_ex_vat, DEFAULT_HOURLY_RATE_EX_VAT)
  const vatRate = Number(candidate.vat_rate_snapshot ?? input.settings?.vat_rate ?? 20)
  const partial = computePartialMinutesForHeadroom(totalMinutes, rate, vatRate, input.headroom)
  if (!partial) return null

  const remainingMinutes = totalMinutes - partial.minutes
  if (remainingMinutes <= 0) return null

  const startAtRaw = candidate.start_at ? new Date(candidate.start_at) : null
  const endAtRaw = candidate.end_at ? new Date(candidate.end_at) : null

  // -------------------------------------------------------------------
  // Fallback: monetary proportion split for entries without start_at/end_at
  // When time entries lack timestamps (e.g. manual entries with only
  // duration), we cannot split by time range. Instead, split by the
  // proportion of minutes that fits under the remaining cap headroom,
  // keeping start_at/end_at as null on both partial and remainder.
  // -------------------------------------------------------------------
  if (!startAtRaw || !endAtRaw || Number.isNaN(startAtRaw.getTime()) || Number.isNaN(endAtRaw.getTime())) {
    console.warn('[OJ Billing] Cap-mode: falling back to monetary split for entry without start_at/end_at:', candidate.id)

    const nowIso = new Date().toISOString()

    // Compute raw duration proportionally to the rounded split
    const rawMinutes = Number(candidate.duration_minutes_raw || totalMinutes)
    const rawBilled = Math.max(Math.round(rawMinutes * (partial.minutes / totalMinutes)), 1)
    const rawRemaining = Math.max(rawMinutes - rawBilled, 0)
    if (rawRemaining <= 0) return null

    const partialEntry = {
      ...candidate,
      duration_minutes_rounded: partial.minutes,
      duration_minutes_raw: rawBilled,
      updated_at: nowIso,
    }

    let remainderEntry = {
      ...candidate,
      duration_minutes_rounded: remainingMinutes,
      duration_minutes_raw: rawRemaining,
      status: 'unbilled',
      billing_run_id: null,
      invoice_id: null,
      billed_at: null,
      paid_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    }

    if (input.persist) {
      if (!input.supabase) throw new Error('Supabase client required for split persist')
      const { data: updatedRow, error: updateError } = await input.supabase
        .from('oj_entries')
        .update({
          duration_minutes_rounded: partial.minutes,
          duration_minutes_raw: rawBilled,
          updated_at: nowIso,
        })
        .eq('id', candidate.id)
        .select('id')
        .maybeSingle()
      if (updateError) throw new Error(updateError.message)
      if (!updatedRow) throw new Error(`Time entry not found while splitting for cap: ${candidate.id}`)

      const { data: inserted, error: insertError } = await input.supabase
        .from('oj_entries')
        .insert(
          buildEntryInsertPayload(candidate, {
            duration_minutes_rounded: remainingMinutes,
            duration_minutes_raw: rawRemaining,
            start_at: null,
            end_at: null,
            miles: null,
            created_at: nowIso,
            updated_at: nowIso,
          })
        )
        .select('*')
        .single()
      if (insertError) throw new Error(insertError.message)

      remainderEntry = { ...inserted, project: candidate.project, work_type: candidate.work_type }
    }

    input.skippedTimeEntries.splice(index, 1, remainderEntry)
    input.selectedTimeEntries.push(partialEntry)

    return { addedIncVat: partial.incVat }
  }

  const diffMinutes = Math.max(Math.round((endAtRaw.getTime() - startAtRaw.getTime()) / 60000), 0)
  if (diffMinutes <= 0) return null

  let rawBilled = Math.round(diffMinutes * (partial.minutes / totalMinutes))
  rawBilled = Math.max(rawBilled, 1)
  if (rawBilled >= diffMinutes) rawBilled = Math.max(diffMinutes - 1, 1)

  const rawRemaining = Math.max(diffMinutes - rawBilled, 0)
  if (rawRemaining <= 0) return null

  const billedEnd = addMinutes(startAtRaw, rawBilled)
  const nowIso = new Date().toISOString()

  const partialEntry = {
    ...candidate,
    duration_minutes_rounded: partial.minutes,
    duration_minutes_raw: rawBilled,
    end_at: billedEnd.toISOString(),
    updated_at: nowIso,
  }

  let remainderEntry = {
    ...candidate,
    duration_minutes_rounded: remainingMinutes,
    duration_minutes_raw: rawRemaining,
    start_at: billedEnd.toISOString(),
    end_at: endAtRaw.toISOString(),
    status: 'unbilled',
    billing_run_id: null,
    invoice_id: null,
    billed_at: null,
    paid_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  }

  if (input.persist) {
    if (!input.supabase) throw new Error('Supabase client required for split persist')
    const { data: updatedRow, error: updateError } = await input.supabase
      .from('oj_entries')
      .update({
        duration_minutes_rounded: partial.minutes,
        duration_minutes_raw: rawBilled,
        end_at: billedEnd.toISOString(),
        updated_at: nowIso,
      })
      .eq('id', candidate.id)
      .select('id')
      .maybeSingle()
    if (updateError) throw new Error(updateError.message)
    if (!updatedRow) throw new Error(`Time entry not found while splitting for cap: ${candidate.id}`)

    const { data: inserted, error: insertError } = await input.supabase
      .from('oj_entries')
      .insert(
        buildEntryInsertPayload(candidate, {
          duration_minutes_rounded: remainingMinutes,
          duration_minutes_raw: rawRemaining,
          start_at: billedEnd.toISOString(),
          end_at: endAtRaw.toISOString(),
          miles: null,
          created_at: nowIso,
          updated_at: nowIso,
        })
      )
      .select('*')
      .single()
    if (insertError) throw new Error(insertError.message)

    remainderEntry = { ...inserted, project: candidate.project, work_type: candidate.work_type }
  }

  input.skippedTimeEntries.splice(index, 1, remainderEntry)
  input.selectedTimeEntries.push(partialEntry)

  return { addedIncVat: partial.incVat }
}

/**
 * Chooses what fits under a monthly cap by the invoice's own arithmetic.
 *
 * The cap used to be checked against a running sum of each item's inc-VAT
 * value, with VAT rounded per item. The invoice rounds VAT per LINE, and lines
 * group many entries, so the invoice total could land a few pence away from the
 * figure the cap check approved (over the cap, or under it with room left).
 * This builds the invoice lines for the selection so far and asks
 * calculateInvoiceTotals, the function that sets the invoice total, whether the
 * candidate still fits.
 */
function createCapSelector(input: {
  billingMode: 'full' | 'cap'
  capIncVat: number | null
  statementMode: boolean
  settings: any
  periodYyyymm: string
  selected: { recurring: any[]; oneOff: any[]; mileage: any[]; time: any[] }
}) {
  const capPounds = input.capIncVat != null ? roundMoney(Number(input.capIncVat) || 0) : null
  let runningIncVat = 0

  const selectionTotalIncVat = () => {
    const lines = input.statementMode
      ? buildStatementLineItems({
        selectedRecurringInstances: input.selected.recurring,
        selectedOneOffEntries: input.selected.oneOff,
        selectedMileageEntries: input.selected.mileage,
        selectedTimeEntries: input.selected.time,
        settings: input.settings,
      })
      : buildDetailedLineItems({
        selectedRecurringInstances: input.selected.recurring,
        selectedOneOffEntries: input.selected.oneOff,
        selectedMileageEntries: input.selected.mileage,
        selectedTimeEntries: input.selected.time,
        settings: input.settings,
        periodYyyymm: input.periodYyyymm,
      })
    return lines.length === 0 ? 0 : roundMoney(calculateInvoiceTotals(lines, 0).totalAmount)
  }

  return {
    /** Adds the item to `list` if the invoice would still be within the cap. */
    include(list: any[], item: any): boolean {
      if (input.billingMode !== 'cap') {
        list.push(item)
        return true
      }
      if (!capPounds || capPounds <= 0) return false
      list.push(item)
      const next = selectionTotalIncVat()
      if (next <= capPounds) {
        runningIncVat = next
        return true
      }
      list.pop()
      return false
    },
    /**
     * The figure a partial split sizes its headroom from. A split part merged
     * into an existing line can move that line's rounded VAT by a penny, so a
     * penny is held back to keep the invoice within the cap.
     */
    runningIncVatForSplit(): number {
      return input.billingMode === 'cap' ? roundMoney(runningIncVat + 0.01) : runningIncVat
    },
  }
}

async function applyPartialSplit(input: {
  supabase: ReturnType<typeof createAdminClient> | null
  persist: boolean
  billingMode: 'full' | 'cap'
  capIncVat: number | null
  runningIncVat: number
  settings: any
  selectedRecurringInstances: any[]
  skippedRecurringInstances: any[]
  selectedMileageEntries: any[]
  skippedMileageEntries: any[]
  selectedTimeEntries: any[]
  skippedTimeEntries: any[]
}) {
  if (input.billingMode !== 'cap') return { addedIncVat: 0 }
  const capPounds = input.capIncVat != null ? roundMoney(Number(input.capIncVat) || 0) : null
  if (!capPounds || capPounds <= 0) return { addedIncVat: 0 }

  const headroom = roundMoney(capPounds - Number(input.runningIncVat || 0))
  if (headroom <= 0.01) return { addedIncVat: 0 }

  const recurringSplit = await splitRecurringInstanceForCap({
    supabase: input.supabase,
    persist: input.persist,
    headroom,
    selectedRecurringInstances: input.selectedRecurringInstances,
    skippedRecurringInstances: input.skippedRecurringInstances,
  })
  if (recurringSplit) return { addedIncVat: recurringSplit.addedIncVat }

  const mileageSplit = await splitMileageEntryForCap({
    supabase: input.supabase,
    persist: input.persist,
    headroom,
    settings: input.settings,
    selectedMileageEntries: input.selectedMileageEntries,
    skippedMileageEntries: input.skippedMileageEntries,
  })
  if (mileageSplit) return { addedIncVat: mileageSplit.addedIncVat }

  const timeSplit = await splitTimeEntryForCap({
    supabase: input.supabase,
    persist: input.persist,
    headroom,
    settings: input.settings,
    selectedTimeEntries: input.selectedTimeEntries,
    skippedTimeEntries: input.skippedTimeEntries,
  })
  if (timeSplit) return { addedIncVat: timeSplit.addedIncVat }

  return { addedIncVat: 0 }
}

async function computeStatementBalanceBefore(input: {
  supabase: ReturnType<typeof createAdminClient>
  vendorId: string
  settings: any
  selectedRecurringInstances: any[]
  skippedRecurringInstances: any[]
  selectedMileageEntries: any[]
  skippedMileageEntries: any[]
  selectedTimeEntries: any[]
  skippedTimeEntries: any[]
  selectedOneOffEntries?: any[]
  skippedOneOffEntries?: any[]
}) {
  const unbilledEntries = [
    ...(input.selectedTimeEntries || []),
    ...(input.selectedMileageEntries || []),
    ...(input.selectedOneOffEntries || []),
    ...(input.skippedTimeEntries || []),
    ...(input.skippedMileageEntries || []),
    ...(input.skippedOneOffEntries || []),
  ]

  const unbilledRecurring = [
    ...(input.selectedRecurringInstances || []),
    ...(input.skippedRecurringInstances || []),
  ]

  let unbilledProjectsTotal = 0
  for (const entry of unbilledEntries) {
    const { incVat } = getEntryCharge(entry, input.settings)
    if (incVat <= 0) continue
    unbilledProjectsTotal = roundMoney(unbilledProjectsTotal + incVat)
  }

  let unbilledRecurringTotal = 0
  for (const instance of unbilledRecurring) {
    const { incVat } = getRecurringCharge(instance)
    if (incVat <= 0) continue
    unbilledRecurringTotal = roundMoney(unbilledRecurringTotal + incVat)
  }

  const { data: unpaidInvoices, error: unpaidInvoiceError } = await input.supabase
    .from('invoices')
    .select('id, total_amount, paid_amount, status, reference')
    .eq('vendor_id', input.vendorId)
    .is('deleted_at', null)
    .ilike('reference', 'OJ Projects %')
    .not('status', 'in', OJ_NOT_OWED_INVOICE_STATUS_FILTER)
    .limit(10000)

  if (unpaidInvoiceError) throw new Error(unpaidInvoiceError.message)

  // Drafts are not owed: see @/lib/oj-projects/outstanding-balance.
  const unpaidInvoiceBalance = sumOwedInvoiceBalance(unpaidInvoices)

  const unbilledTotal = roundMoney(unbilledProjectsTotal + unbilledRecurringTotal)
  const balanceBefore = roundMoney(unpaidInvoiceBalance + unbilledTotal)

  return { balanceBefore, unpaidInvoiceBalance, unbilledTotal }
}

function buildStatementLineItems(input: {
  selectedRecurringInstances: any[]
  selectedMileageEntries: any[]
  selectedTimeEntries: any[]
  selectedOneOffEntries?: any[]
  settings: any
}) {
  const vatGroups = new Map<number, number>()
  const addGroup = (vatRate: number, exVat: number) => {
    if (!Number.isFinite(exVat) || exVat <= 0) return
    const key = Number(vatRate || 0)
    vatGroups.set(key, roundMoney((vatGroups.get(key) || 0) + exVat))
  }

  for (const c of input.selectedRecurringInstances || []) {
    const charge = getRecurringCharge(c)
    addGroup(charge.vatRate, charge.exVat)
  }

  for (const e of input.selectedOneOffEntries || []) {
    const charge = getEntryCharge(e, input.settings)
    addGroup(charge.vatRate, charge.exVat)
  }

  for (const e of input.selectedMileageEntries || []) {
    const charge = getEntryCharge(e, input.settings)
    addGroup(charge.vatRate, charge.exVat)
  }

  for (const e of input.selectedTimeEntries || []) {
    const charge = getEntryCharge(e, input.settings)
    addGroup(charge.vatRate, charge.exVat)
  }

  const lineItems: Array<{
    catalog_item_id: string | null
    description: string
    quantity: number
    unit_price: number
    discount_percentage: number
    vat_rate: number
  }> = []

  const sortedVatRates = [...vatGroups.keys()].sort((a, b) => b - a)
  for (const vatRate of sortedVatRates) {
    const exVat = vatGroups.get(vatRate) || 0
    if (exVat <= 0) continue
    const label =
      vatRate === 0
        ? 'Account balance payment (zero-rated)'
        : `Account balance payment (${vatRate}% VAT)`
    lineItems.push({
      catalog_item_id: null,
      description: label,
      quantity: 1,
      unit_price: roundMoney(exVat),
      discount_percentage: 0,
      vat_rate: vatRate,
    })
  }

  return lineItems
}

function buildDetailedLineItems(input: {
  selectedRecurringInstances: any[]
  selectedMileageEntries: any[]
  selectedTimeEntries: any[]
  selectedOneOffEntries?: any[]
  settings: any
  periodYyyymm: string
}) {
  const lineItems: Array<{
    catalog_item_id: string | null
    description: string
    quantity: number
    unit_price: number
    discount_percentage: number
    vat_rate: number
  }> = []

  for (const c of input.selectedRecurringInstances || []) {
    const description = buildRecurringChargeDescription({
      description: c?.description_snapshot,
      periodYyyymm: c?.period_yyyymm,
      coverageStart: c?.coverage_start,
      coverageEnd: c?.coverage_end,
      currentPeriodYyyymm: input.periodYyyymm,
    })
    lineItems.push({
      catalog_item_id: null,
      description,
      quantity: 1,
      unit_price: Number(c.amount_ex_vat_snapshot || 0),
      discount_percentage: 0,
      vat_rate: Number(c.vat_rate_snapshot || 0),
    })
  }

  for (const e of input.selectedOneOffEntries || []) {
    const exVat = roundMoney(Number(e.amount_ex_vat_snapshot || 0))
    // Must match getEntryCharge, which is what the cap accounting counted this
    // entry at. `|| 0` here would invoice a null-snapshot one-off at 0% VAT
    // while the cap had already reserved room for it at 20%.
    const vatRate = Number(e.vat_rate_snapshot ?? input.settings?.vat_rate ?? 20)
    const projectLabel = e?.project?.project_code
      ? `${e.project.project_code}: ${e.project.project_name || 'Project'}`
      : e?.project?.project_name || 'Project'
    const desc = e.description ? `, ${String(e.description).replace(/\s+/g, ' ').trim()}` : ''
    lineItems.push({
      catalog_item_id: null,
      description: `${projectLabel}${desc}`,
      quantity: 1,
      unit_price: exVat,
      discount_percentage: 0,
      vat_rate: vatRate,
    })
  }

  // One mileage line per VAT rate: entries logged before mileage carried VAT
  // keep their 0% rate if they are billed alongside newer ones.
  const mileageByVat = new Map<number, any[]>()
  for (const e of input.selectedMileageEntries || []) {
    const vatRate = mileageVatRate(e)
    mileageByVat.set(vatRate, [...(mileageByVat.get(vatRate) || []), e])
  }
  for (const [mileageVat, selectedMileage] of mileageByVat) {
    const totalMiles = selectedMileage.reduce((acc: number, e: any) => acc + Number(e.miles || 0), 0)
    const rateSet = new Set(selectedMileage.map((e: any) => resolveRate(e.mileage_rate_snapshot, input.settings?.mileage_rate, DEFAULT_MILEAGE_RATE)))
    if (rateSet.size === 1) {
      const rate = [...rateSet][0]
      const totalExVat = selectedMileage.reduce((acc: number, e: any) => acc + getEntryCharge(e, input.settings).exVat, 0)
      lineItems.push({
        catalog_item_id: null,
        description: `Mileage (${totalMiles.toFixed(2)} miles @ £${rate.toFixed(3)}/mile)`,
        ...mileageLineAmounts(totalMiles, rate, totalExVat),
        discount_percentage: 0,
        vat_rate: mileageVat,
      })
    } else {
      const totalExVat = selectedMileage.reduce((acc: number, e: any) => {
        const miles = Number(e.miles || 0)
        const rate = resolveRate(e.mileage_rate_snapshot, input.settings?.mileage_rate, DEFAULT_MILEAGE_RATE)
        return acc + roundMoney(miles * rate)
      }, 0)
      lineItems.push({
        catalog_item_id: null,
        description: `Mileage (${totalMiles.toFixed(2)} miles)`,
        quantity: 1,
        unit_price: roundMoney(totalExVat),
        discount_percentage: 0,
        vat_rate: mileageVat,
      })
    }
  }

  const timeByProjectVat = new Map<string, { project: any; vatRate: number; entries: any[] }>()
  for (const e of input.selectedTimeEntries || []) {
    const vatRate = Number(e.vat_rate_snapshot ?? input.settings?.vat_rate ?? 20)
    const key = `${e.project_id}:${vatRate}`
    const bucket = timeByProjectVat.get(key) || { project: e.project, vatRate, entries: [] }
    bucket.entries.push(e)
    timeByProjectVat.set(key, bucket)
  }

  for (const [, bucket] of timeByProjectVat) {
    const project = bucket.project
    const totalMinutes = bucket.entries.reduce((acc: number, e: any) => acc + Number(e.duration_minutes_rounded || 0), 0)
    const totalHours = totalMinutes / 60
    const totalExVat = bucket.entries.reduce((acc: number, e: any) => {
      const minutes = Number(e.duration_minutes_rounded || 0)
      const hours = minutes / 60
      const rate = resolveRate(e.hourly_rate_ex_vat_snapshot, input.settings?.hourly_rate_ex_vat, DEFAULT_HOURLY_RATE_EX_VAT)
      return acc + roundMoney(hours * rate)
    }, 0)

    const label = project?.project_code
      ? `${project.project_code}: ${project.project_name || 'Project'}`
      : project?.project_name || 'Project'

    lineItems.push({
      catalog_item_id: null,
      description: `${label} (${totalHours.toFixed(2)}h)`,
      quantity: 1,
      unit_price: roundMoney(totalExVat),
      discount_percentage: 0,
      vat_rate: bucket.vatRate,
    })
  }

  return lineItems
}

async function buildDryRunPreview(input: {
  supabase: ReturnType<typeof createAdminClient>
  vendorId: string
  vendor: any
  period: { period_start: string; period_end: string; period_yyyymm: string }
  invoiceDate: string
}) {
  const { supabase, vendorId, vendor, period, invoiceDate } = input

  const { data: settings } = await supabase
    .from('oj_vendor_billing_settings')
    .select('*')
    .eq('vendor_id', vendorId)
    .maybeSingle()

  const billingMode: 'full' | 'cap' = settings?.billing_mode === 'cap' ? 'cap' : 'full'
  const capIncVat = billingMode === 'cap' && typeof settings?.monthly_cap_inc_vat === 'number' ? settings.monthly_cap_inc_vat : null
  const statementMode = !!settings?.statement_mode

  const { data: recurringChargeDefs, error: recurringError } = await supabase
    .from('oj_vendor_recurring_charges')
    .select('*')
    .eq('vendor_id', vendorId)
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true })
  if (recurringError) throw new Error(recurringError.message)

  const { data: existingInstances, error: existingInstanceError } = await supabase
    .from('oj_recurring_charge_instances')
    .select('*, recurring_charge:oj_vendor_recurring_charges(is_active)')
    .eq('vendor_id', vendorId)
    .eq('status', 'unbilled')
    .lte('period_end', period.period_end)
    .order('period_end', { ascending: true })
    .order('sort_order_snapshot', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(10000)
  if (existingInstanceError) throw new Error(existingInstanceError.message)
  const activeExistingInstances = (existingInstances || []).filter(isRecurringInstanceActive)

  const { data: periodInstances, error: periodInstancesError } = await supabase
    .from('oj_recurring_charge_instances')
    .select('recurring_charge_id, period_yyyymm')
    .eq('vendor_id', vendorId)
    .eq('period_yyyymm', period.period_yyyymm)
    .limit(10000)

  if (periodInstancesError) throw new Error(periodInstancesError.message)

  const lastChargedPeriodStarts = await loadLastChargedPeriodStarts(supabase, vendorId, period.period_start)

  const virtualInstances: any[] = []
  for (const c of (recurringChargeDefs || [])) {
    const chargePeriod = getRecurringChargePeriod(
      String(c.frequency || 'monthly'),
      period,
      lastChargedPeriodStarts.get(String(c.id)) ?? null
    )
    if (!chargePeriod) continue // not due this billing run

    // Check if instance already exists for this charge's specific period
    const alreadyExists = (existingInstances || []).some(
      (inst: any) => String(inst.recurring_charge_id) === String(c.id) && String(inst.period_yyyymm) === chargePeriod.period_yyyymm
    ) || (periodInstances || []).some(
      (inst: any) => String(inst.recurring_charge_id) === String(c.id) && String(inst.period_yyyymm) === chargePeriod.period_yyyymm
    )
    if (alreadyExists) continue

    const coverage = getFinalRecurringCoverage(String(c.frequency || 'monthly'), chargePeriod, Number(c.amount_ex_vat || 0), c.end_date)
    if (!coverage) continue
    virtualInstances.push({
      vendor_id: vendorId,
      recurring_charge_id: c.id,
      period_yyyymm: chargePeriod.period_yyyymm,
      period_start: chargePeriod.period_start,
      period_end: chargePeriod.period_end,
      coverage_start: coverage.start,
      coverage_end: coverage.end,
      description_snapshot: coverage.isProrated ? `${c.description} (final charge, prorated through ${coverage.end})` : String(c.description || ''),
      amount_ex_vat_snapshot: coverage.amountExVat,
      vat_rate_snapshot: Number(c.vat_rate || 0),
      sort_order_snapshot: Number(c.sort_order || 0),
      created_at: new Date().toISOString(),
    })
  }

  const eligibleRecurringInstances = [...activeExistingInstances, ...virtualInstances].sort((a: any, b: any) => {
    if (String(a.period_end || '') !== String(b.period_end || '')) {
      return String(a.period_end || '').localeCompare(String(b.period_end || ''))
    }
    if (Number(a.sort_order_snapshot || 0) !== Number(b.sort_order_snapshot || 0)) {
      return Number(a.sort_order_snapshot || 0) - Number(b.sort_order_snapshot || 0)
    }
    return String(a.created_at || '').localeCompare(String(b.created_at || ''))
  })

  const { data: eligibleEntries, error: entriesError } = await supabase
    .from('oj_entries')
    .select(
      `
      *,
      project:oj_projects(
        id,
        project_code,
        project_name
      ),
      work_type:oj_work_types(
        id,
        name
      )
    `
    )
    .eq('vendor_id', vendorId)
    .eq('status', 'unbilled')
    .eq('billable', true)
    .lte('entry_date', period.period_end)
    .order('entry_date', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(10000)
  if (entriesError) throw new Error(entriesError.message)

  const oneOffEntries = (eligibleEntries || []).filter((e: any) => e.entry_type === 'one_off')
  const mileageEntries = (eligibleEntries || []).filter((e: any) => e.entry_type === 'mileage')
  const timeEntries = (eligibleEntries || []).filter((e: any) => e.entry_type === 'time')

  const selectedRecurringInstances: any[] = []
  const selectedOneOff: any[] = []
  const selectedMileage: any[] = []
  const selectedTime: any[] = []
  const skippedRecurringInstances: any[] = []
  const skippedOneOff: any[] = []
  const skippedMileage: any[] = []
  const skippedTime: any[] = []

  const capSelector = createCapSelector({
    billingMode,
    capIncVat,
    statementMode,
    settings,
    periodYyyymm: period.period_yyyymm,
    selected: { recurring: selectedRecurringInstances, oneOff: selectedOneOff, mileage: selectedMileage, time: selectedTime },
  })

  for (const c of eligibleRecurringInstances || []) {
    if (!capSelector.include(selectedRecurringInstances, c)) skippedRecurringInstances.push(c)
  }

  for (const e of oneOffEntries) {
    if (!capSelector.include(selectedOneOff, e)) skippedOneOff.push(e)
  }

  for (const e of mileageEntries) {
    if (!capSelector.include(selectedMileage, e)) skippedMileage.push(e)
  }

  for (const e of timeEntries) {
    if (!capSelector.include(selectedTime, e)) skippedTime.push(e)
  }

  await applyPartialSplit({
    supabase,
    persist: false,
    billingMode,
    capIncVat,
    runningIncVat: capSelector.runningIncVatForSplit(),
    settings,
    selectedRecurringInstances,
    skippedRecurringInstances,
    selectedMileageEntries: selectedMileage,
    skippedMileageEntries: skippedMileage,
    selectedTimeEntries: selectedTime,
    skippedTimeEntries: skippedTime,
  })

  let statementBalanceBefore: number | null = null
  if (statementMode && billingMode === 'cap' && capIncVat != null && capIncVat > 0) {
    const summary = await computeStatementBalanceBefore({
      supabase,
      vendorId,
      settings,
      selectedRecurringInstances,
      skippedRecurringInstances,
      selectedMileageEntries: selectedMileage,
      skippedMileageEntries: skippedMileage,
      selectedTimeEntries: selectedTime,
      skippedTimeEntries: skippedTime,
      selectedOneOffEntries: selectedOneOff,
      skippedOneOffEntries: skippedOneOff,
    })
    statementBalanceBefore = summary.balanceBefore
  }

  const carriedForwardIncVat =
    billingMode === 'cap'
      ? roundMoney(
        (skippedRecurringInstances || []).reduce((acc: number, item: any) => {
          const charge = getRecurringCharge(item)
          return acc + charge.incVat
        }, 0) +
        (skippedOneOff || []).reduce((acc: number, item: any) => {
          const charge = getEntryCharge(item, settings)
          return acc + charge.incVat
        }, 0) +
        (skippedMileage || []).reduce((acc: number, item: any) => {
          const charge = getEntryCharge(item, settings)
          return acc + charge.incVat
        }, 0) +
        (skippedTime || []).reduce((acc: number, item: any) => {
          const charge = getEntryCharge(item, settings)
          return acc + charge.incVat
        }, 0)
      )
      : null

  const hasAnyEligible = (eligibleRecurringInstances?.length || 0) > 0 || (eligibleEntries?.length || 0) > 0
  const hasAnySelected = selectedRecurringInstances.length + selectedOneOff.length + selectedMileage.length + selectedTime.length > 0

  if (!hasAnySelected) {
    return {
      vendor_id: vendorId,
      vendor_name: vendor?.name || '',
      billing_mode: billingMode,
      statement_mode: statementMode,
      would_invoice: false,
      reason: hasAnyEligible && billingMode === 'cap'
        ? 'Nothing could be billed within the monthly cap.'
        : 'No eligible items to bill.',
    }
  }

  let lineItems = statementMode
    ? buildStatementLineItems({
        selectedRecurringInstances,
        selectedOneOffEntries: selectedOneOff,
        selectedMileageEntries: selectedMileage,
        selectedTimeEntries: selectedTime,
        settings,
      })
    : buildDetailedLineItems({
        selectedRecurringInstances,
        selectedOneOffEntries: selectedOneOff,
        selectedMileageEntries: selectedMileage,
        selectedTimeEntries: selectedTime,
        settings,
        periodYyyymm: period.period_yyyymm,
      })

  if (lineItems.length === 0) {
    return {
      vendor_id: vendorId,
      vendor_name: vendor?.name || '',
      billing_mode: billingMode,
      statement_mode: statementMode,
      would_invoice: false,
      reason: 'No invoice line items generated.',
    }
  }

  let totals = calculateInvoiceTotals(lineItems, 0)
  if (statementMode && billingMode === 'cap' && capIncVat != null && capIncVat > 0 && statementBalanceBefore != null) {
    const targetIncVat = roundMoney(Math.min(statementBalanceBefore, capIncVat))
    const adjusted = applyStatementCapTopUp({
      lineItems,
      totals,
      targetIncVat,
      vatRate: Number(settings?.vat_rate ?? 20),
    })
    lineItems = adjusted.lineItems
    totals = adjusted.totals
  }
  // Net-7 is the house default (owner rule 2026-08-31); a client given longer
  // carries their own payment_terms.
  const paymentTerms = typeof vendor?.payment_terms === 'number' ? vendor.payment_terms : DEFAULT_PAYMENT_TERMS_DAYS
  const dueDate = addDaysIsoDate(invoiceDate, paymentTerms)

  let notes = ''
  let attachTimesheet = false
  if (statementMode) {
    notes = await buildStatementNotes({
      supabase,
      vendorId,
      period_start: period.period_start,
      period_end: period.period_end,
      invoiceDate,
      capIncVat,
      settings,
      selectedRecurringInstances,
      skippedRecurringInstances,
      selectedMileageEntries: selectedMileage,
      skippedMileageEntries: skippedMileage,
      selectedTimeEntries: selectedTime,
      skippedTimeEntries: skippedTime,
      invoiceTotalIncVat: totals.totalAmount,
    })
  } else {
    const notesFull = buildInvoiceNotes({
      period_start: period.period_start,
      period_end: period.period_end,
      selectedTimeEntries: selectedTime,
      selectedMileageEntries: selectedMileage,
      selectedOneOffEntries: selectedOneOff,
      includeEntryDetails: true,
      billingMode,
      capIncVat,
      carriedForwardIncVat,
      carriedForwardRecurringInstances: skippedRecurringInstances,
      carriedForwardMileageEntries: skippedMileage,
      carriedForwardTimeEntries: skippedTime,
      carriedForwardOneOffEntries: skippedOneOff,
      settings,
    })
    const notesCompact = buildInvoiceNotes({
      period_start: period.period_start,
      period_end: period.period_end,
      selectedTimeEntries: selectedTime,
      selectedMileageEntries: selectedMileage,
      selectedOneOffEntries: selectedOneOff,
      includeEntryDetails: false,
      billingMode,
      capIncVat,
      carriedForwardIncVat,
      carriedForwardRecurringInstances: skippedRecurringInstances,
      carriedForwardMileageEntries: skippedMileage,
      carriedForwardTimeEntries: skippedTime,
      carriedForwardOneOffEntries: skippedOneOff,
      settings,
    })
    attachTimesheet = notesFull.length > OJ_INVOICE_NOTES_MAX_CHARS
    notes = attachTimesheet ? `${notesCompact}\n\nFull breakdown attached as Timesheet PDF.` : notesFull
  }

  return {
    vendor_id: vendorId,
    vendor_name: vendor?.name || '',
    billing_mode: billingMode,
    statement_mode: statementMode,
    would_invoice: true,
    invoice_preview: {
      invoice_date: invoiceDate,
      due_date: dueDate,
      reference: `OJ Projects ${period.period_yyyymm}`,
      totals,
      line_items: lineItems,
      notes,
      attach_timesheet: attachTimesheet,
      cap_inc_vat: capIncVat,
      carried_forward_inc_vat: carriedForwardIncVat,
      selected_counts: {
        recurring: selectedRecurringInstances.length,
        one_off: selectedOneOff.length,
        mileage: selectedMileage.length,
        time: selectedTime.length,
      },
      skipped_counts: {
        recurring: skippedRecurringInstances.length,
        one_off: skippedOneOff.length,
        mileage: skippedMileage.length,
        time: skippedTime.length,
      },
    },
  }
}

async function buildStatementNotes(input: {
  supabase: ReturnType<typeof createAdminClient>
  vendorId: string
  period_start: string
  period_end: string
  invoiceDate: string
  capIncVat: number | null
  settings: any
  selectedRecurringInstances: any[]
  skippedRecurringInstances: any[]
  selectedMileageEntries: any[]
  skippedMileageEntries: any[]
  selectedTimeEntries: any[]
  skippedTimeEntries: any[]
  invoiceTotalIncVat: number
}) {
  const supabase = input.supabase

  const unbilledEntries = [
    ...(input.selectedTimeEntries || []),
    ...(input.selectedMileageEntries || []),
    ...(input.skippedTimeEntries || []),
    ...(input.skippedMileageEntries || []),
  ]
  const unbilledRecurring = [
    ...(input.selectedRecurringInstances || []),
    ...(input.skippedRecurringInstances || []),
  ]

  const unbilledProjectBalances = new Map<string, { label: string; amount: number }>()
  let unbilledProjectsTotal = 0
  for (const entry of unbilledEntries) {
    const { incVat } = getEntryCharge(entry, input.settings)
    if (incVat <= 0) continue
    const projectLabel = getProjectLabel(entry?.project)
    const key = String(entry?.project_id || projectLabel)
    const existing = unbilledProjectBalances.get(key) || { label: projectLabel, amount: 0 }
    existing.amount = roundMoney(existing.amount + incVat)
    unbilledProjectBalances.set(key, existing)
    unbilledProjectsTotal = roundMoney(unbilledProjectsTotal + incVat)
  }

  let unbilledRecurringTotal = 0
  for (const instance of unbilledRecurring) {
    const { incVat } = getRecurringCharge(instance)
    if (incVat <= 0) continue
    unbilledRecurringTotal = roundMoney(unbilledRecurringTotal + incVat)
  }

  const { data: unpaidInvoices, error: unpaidInvoiceError } = await supabase
    .from('invoices')
    .select('id, total_amount, paid_amount, status, reference')
    .eq('vendor_id', input.vendorId)
    .is('deleted_at', null)
    .ilike('reference', 'OJ Projects %')
    .not('status', 'in', OJ_NOT_OWED_INVOICE_STATUS_FILTER)
    .limit(10000)

  if (unpaidInvoiceError) throw new Error(unpaidInvoiceError.message)

  // Drafts are not owed: see @/lib/oj-projects/outstanding-balance.
  const unpaidInvoiceIds = (unpaidInvoices || []).map((i: any) => String(i.id))
  const unpaidInvoiceBalance = sumOwedInvoiceBalance(unpaidInvoices)

  const billedProjectBalances = new Map<string, { label: string; amount: number }>()
  let billedRecurringTotal = 0

  if (unpaidInvoiceIds.length > 0) {
    const { data: billedEntries, error: billedEntriesError } = await supabase
      .from('oj_entries')
      .select(
        `
        entry_type,
        entry_date,
        project_id,
        project:oj_projects(
          project_code,
          project_name
        ),
        duration_minutes_rounded,
        miles,
        hourly_rate_ex_vat_snapshot,
        vat_rate_snapshot,
        mileage_rate_snapshot
      `
      )
      .eq('vendor_id', input.vendorId)
      .eq('billable', true)
      .eq('status', 'billed')
      .in('invoice_id', unpaidInvoiceIds)
      .lte('entry_date', input.period_end)
      .limit(10000)

    if (billedEntriesError) throw new Error(billedEntriesError.message)

    for (const entry of billedEntries || []) {
      const { incVat } = getEntryCharge(entry, input.settings)
      if (incVat <= 0) continue
      const projectLabel = getProjectLabel((entry as any)?.project)
      const key = String((entry as any)?.project_id || projectLabel)
      const existing = billedProjectBalances.get(key) || { label: projectLabel, amount: 0 }
      existing.amount = roundMoney(existing.amount + incVat)
      billedProjectBalances.set(key, existing)
    }

    const { data: billedRecurring, error: billedRecurringError } = await supabase
      .from('oj_recurring_charge_instances')
      .select('amount_ex_vat_snapshot, vat_rate_snapshot, period_end')
      .eq('vendor_id', input.vendorId)
      .eq('status', 'billed')
      .in('invoice_id', unpaidInvoiceIds)
      .lte('period_end', input.period_end)
      .limit(10000)

    if (billedRecurringError) throw new Error(billedRecurringError.message)

    for (const instance of billedRecurring || []) {
      const { incVat } = getRecurringCharge(instance)
      if (incVat <= 0) continue
      billedRecurringTotal = roundMoney(billedRecurringTotal + incVat)
    }
  }

  const grossProjectBalances = new Map<string, { label: string; amount: number }>()
  for (const [key, value] of billedProjectBalances.entries()) {
    grossProjectBalances.set(key, { ...value })
  }
  for (const [key, value] of unbilledProjectBalances.entries()) {
    const existing = grossProjectBalances.get(key) || { label: value.label, amount: 0 }
    existing.amount = roundMoney(existing.amount + value.amount)
    grossProjectBalances.set(key, existing)
  }

  const grossProjectsTotal = roundMoney(
    [...grossProjectBalances.values()].reduce((acc, item) => acc + Number(item.amount || 0), 0)
  )

  const grossRecurringTotal = roundMoney(unbilledRecurringTotal + billedRecurringTotal)
  const grossOutstanding = roundMoney(grossProjectsTotal + grossRecurringTotal)

  const unbilledTotal = roundMoney(unbilledProjectsTotal + unbilledRecurringTotal)
  const balanceBefore = roundMoney(unpaidInvoiceBalance + unbilledTotal)
  const balanceAfter = roundMoney(Math.max(balanceBefore - input.invoiceTotalIncVat, 0))

  const unallocatedBalance = grossOutstanding <= 0 && balanceBefore > 0 ? balanceBefore : 0
  const scale = grossOutstanding > 0 ? balanceBefore / grossOutstanding : 0
  const netProjectBalances = [...grossProjectBalances.values()].map((item) => ({
    label: item.label,
    amount: roundMoney(item.amount * scale),
  }))
  let netRecurringTotal = roundMoney(grossRecurringTotal * scale)

  netProjectBalances.sort((a, b) => b.amount - a.amount)

  const projectedTotal = roundMoney(netProjectBalances.reduce((acc, item) => acc + item.amount, 0) + netRecurringTotal)
  const balanceDiff = roundMoney(balanceBefore - projectedTotal)
  if (Math.abs(balanceDiff) >= 0.01) {
    if (netRecurringTotal > 0) {
      netRecurringTotal = roundMoney(netRecurringTotal + balanceDiff)
    } else if (netProjectBalances.length > 0) {
      netProjectBalances[netProjectBalances.length - 1].amount = roundMoney(
        netProjectBalances[netProjectBalances.length - 1].amount + balanceDiff
      )
    }
  }

  const lines: string[] = []
  lines.push(OJ_NOTES_STATEMENT_HEADING)
  lines.push(`Billing month: ${input.period_start} to ${input.period_end}`)
  lines.push(`Balance before this invoice: ${formatCurrency(balanceBefore)}`)
  lines.push(`This invoice: ${formatCurrency(input.invoiceTotalIncVat)}`)
  lines.push(`Balance after this invoice is paid: ${formatCurrency(balanceAfter)}`)

  lines.push('')
  lines.push('Outstanding balance by project (inc VAT)')
  if (unallocatedBalance > 0) {
    lines.push(`- Unallocated balance: ${formatCurrency(unallocatedBalance)}`)
  } else if (netProjectBalances.length === 0 && netRecurringTotal <= 0) {
    lines.push('- No outstanding balance')
  } else {
    for (const item of netProjectBalances) {
      if (item.amount <= 0) continue
      lines.push(`- ${item.label}: ${formatCurrency(item.amount)}`)
    }
    if (netRecurringTotal > 0) {
      lines.push(`- Recurring charges: ${formatCurrency(netRecurringTotal)}`)
    }
  }

  const monthlyCap = typeof input.capIncVat === 'number' && input.capIncVat > 0
    ? Number(input.capIncVat)
    : Number(input.invoiceTotalIncVat)

  const projectionBase = balanceAfter > 0 ? balanceAfter : 0
  const projectionStartOffset = input.invoiceTotalIncVat > 0 ? 1 : 0

  if (Number.isFinite(monthlyCap) && monthlyCap > 0 && projectionBase > 0) {
    lines.push('')
    lines.push(`Payment plan projection (after this invoice is paid, assuming ${formatCurrency(monthlyCap)} / month and no new work):`)

    let remaining = projectionBase
    let monthOffset = 0
    const maxMonths = 120
    const invoiceDateUtc = parseIsoDateUtc(input.invoiceDate)

    while (remaining > 0 && monthOffset < maxMonths) {
      const payment = roundMoney(Math.min(monthlyCap, remaining))
      const label = formatMonthLabel(addMonthsUtc(invoiceDateUtc, monthOffset + projectionStartOffset))
      lines.push(`- ${label}: ${formatCurrency(payment)}`)
      remaining = roundMoney(remaining - payment)
      monthOffset += 1
    }

    if (remaining > 0) {
      lines.push(`- Remaining after ${maxMonths} months: ${formatCurrency(remaining)}`)
    }
  }

  lines.push('')
  lines.push('Payments are applied proportionally across the total balance.')

  return lines.join('\n')
}

/** Puts every row a run still holds at billing_pending back in the unbilled queue. */
async function releaseRowsHeldByRun(supabase: ReturnType<typeof createAdminClient>, billingRunId: string) {
  const nowIso = new Date().toISOString()
  const patch = { status: 'unbilled', billing_run_id: null, invoice_id: null, billed_at: null, paid_at: null, updated_at: nowIso }
  for (const table of ['oj_entries', 'oj_recurring_charge_instances'] as const) {
    await throwOnMutationError(
      supabase.from(table).update(patch).eq('billing_run_id', billingRunId).eq('status', 'billing_pending'),
      `Failed to release ${table} rows held by billing run ${billingRunId} after its invoice was voided`
    )
  }
}

async function loadInvoiceWithDetails(supabase: ReturnType<typeof createAdminClient>, invoiceId: string) {
  const { data, error } = await supabase
    .from('invoices')
    .select(
      `
      *,
      vendor:invoice_vendors(*),
      line_items:invoice_line_items(*),
      payments:invoice_payments(*)
    `
    )
    .eq('id', invoiceId)
    .single()

  if (error) return { error: error.message as string }
  return { invoice: data as InvoiceWithDetails }
}

/**
 * A send whose outcome is unknown: the request left and no answer came back, so the client may
 * already hold the invoice. The claim is KEPT with this state, so no later run emails it again,
 * and a person checks Sent Items. A definite refusal still releases the claim, as before, so
 * the next weekday's run can retry it.
 */
const INACTIVE_CLIENT_SKIP_REASON = 'Client is deactivated, so it is not billed'

const OJ_SEND_OUTCOME_UNKNOWN = 'outcome_unknown'
const OJ_UNKNOWN_SEND_MESSAGE =
  'The invoice email may or may not have been sent: the connection dropped before an answer came back. Check Sent Items. If it is there, the client has it: do not send it again. If it is not, send it from the invoice page. It will not be sent automatically.'

function ojSendOutcomeWasUnknown(response: unknown): boolean {
  return Boolean(
    response && typeof response === 'object' && (response as { state?: unknown }).state === OJ_SEND_OUTCOME_UNKNOWN
  )
}

function buildOjInvoiceSendClaimParams(input: {
  invoiceId: string
  billingRunId: string
  to: string
  cc: string[]
  subject: string
}) {
  const claimKey = `cron:oj-projects-billing:invoice-send:${input.invoiceId}`
  const claimHash = computeIdempotencyRequestHash({
    invoice_id: input.invoiceId,
    billing_run_id: input.billingRunId,
    to: input.to.trim().toLowerCase(),
    cc: input.cc.map((value) => value.trim().toLowerCase()).sort(),
    subject: input.subject
  })

  return { claimKey, claimHash }
}

export async function GET(request: Request) {
  const authResult = authorizeCronRequest(request)
  if (!authResult.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(request.url)
  const force = url.searchParams.get('force') === 'true'
  // `preview=true` used to lock rows and create a real draft invoice (it only
  // skipped the email). It now means exactly the same as `dry_run=true`: read
  // only, nothing created, nothing locked, nothing sent.
  const preview = url.searchParams.get('preview') === 'true'
  const dryRun = url.searchParams.get('dry_run') === 'true' || preview
  const vendorFilter = url.searchParams.get('vendor_id')

  const now = new Date()
  const period = getPreviousMonthPeriod(now)
  const invoiceDate = formatInTimeZone(now, LONDON_TZ, 'yyyy-MM-dd')

  const supabase = createAdminClient()

  // The day check. The job is scheduled every weekday at 09:05 UTC. Last month's pass starts
  // on the first weekday of the month, and one record per billed month says whether it has
  // finished: until it has, each weekday run up to the 7th carries on with it, and once it
  // has, nothing more is billed that month. The rules are in @/lib/oj-projects/billing-pass.
  // `force` skips all of it, as it always skipped the old "is it the 1st" check.
  //
  // Only a scheduled, real, every-client run keeps the record. A dry run, a preview, a forced
  // run or a single-client run reads it at most and never creates or changes it.
  const tracksPass = !force && !dryRun && !preview && !vendorFilter
  let passRecord: BillingPassRecord | null = null
  if (!force) {
    try {
      passRecord = await loadBillingPassRecord(supabase, period.period_yyyymm)
    } catch (passRecordError) {
      // Fail closed: without the record we cannot tell a finished pass from an unfinished one.
      console.error('Failed to read the OJ billing pass record', passRecordError)
      if (tracksPass) {
        await reportCronFailure('oj-projects-billing', passRecordError, {
          billed_month: period.period_yyyymm,
          what_happened: 'The billing pass record could not be read, so nothing was billed on this run.',
        })
      }
      return NextResponse.json({ error: 'Failed to read the billing pass record' }, { status: 500 })
    }
  }

  const passDecision = decideBillingPass({
    todayIso: invoiceDate,
    billedMonth: period.period_yyyymm,
    force,
    record: passRecord,
  })
  if (passDecision.action === 'skip' || (passDecision.action === 'alert_unfinished' && !tracksPass)) {
    return NextResponse.json({ skipped: true, reason: passDecision.reason })
  }

  if (tracksPass && passDecision.action === 'run' && !passRecord) {
    try {
      await startBillingPass(supabase, period.period_yyyymm)
    } catch (passStartError) {
      // No record, no pass: billing without one would leave nothing to say it had finished.
      console.error('Failed to record the start of the OJ billing pass', passStartError)
      await reportCronFailure('oj-projects-billing', passStartError, {
        billed_month: period.period_yyyymm,
        what_happened: 'The billing pass record could not be created, so nothing was billed on this run.',
      })
      return NextResponse.json({ error: 'Failed to record the start of the billing pass' }, { status: 500 })
    }
  }

  // Unblock anything left locked by a run that never finished in an earlier
  // month, before we work out who to bill. Read-only modes skip this, and so
  // does the run that only reports an unfinished pass, which bills nothing.
  let recovery: Awaited<ReturnType<typeof recoverUnfinishedBillingRuns>> | null = null
  if (!dryRun && !preview && passDecision.action === 'run') {
    try {
      recovery = await recoverUnfinishedBillingRuns(supabase, period.period_yyyymm)
    } catch (recoveryError) {
      console.error('Failed to recover unfinished OJ billing runs', recoveryError)
    }
  }

  const vendorIds = new Set<string>()

  if (vendorFilter) {
    vendorIds.add(String(vendorFilter))
  } else {
    // Vendors with eligible entries up to period_end
    const { data: entryVendors, error: entryVendorError } = await supabase
      .from('oj_entries')
      .select('vendor_id')
      .eq('status', 'unbilled')
      .eq('billable', true)
      .lte('entry_date', period.period_end)
      .limit(10000)

    if (entryVendorError) {
      console.error('Failed to load OJ billing entry vendors', entryVendorError)
      return NextResponse.json({ error: 'Failed to load billing vendor candidates' }, { status: 500 })
    }
    for (const row of entryVendors || []) {
      if (row?.vendor_id) vendorIds.add(String(row.vendor_id))
    }

    // Vendors with active recurring charges
    const { data: chargeVendors, error: chargeVendorError } = await supabase
      .from('oj_vendor_recurring_charges')
      .select('vendor_id')
      .eq('is_active', true)
      .limit(10000)

    if (chargeVendorError) {
      console.error('Failed to load OJ billing recurring-charge vendors', chargeVendorError)
      return NextResponse.json({ error: 'Failed to load billing vendor candidates' }, { status: 500 })
    }
    for (const row of chargeVendors || []) {
      if (row?.vendor_id) vendorIds.add(String(row.vendor_id))
    }

    // Vendors with unbilled recurring charge instances (carry-forward)
    const { data: instanceVendors, error: instanceVendorError } = await supabase
      .from('oj_recurring_charge_instances')
      .select('vendor_id')
      .eq('status', 'unbilled')
      .lte('period_end', period.period_end)
      .limit(10000)

    if (instanceVendorError) {
      console.error('Failed to load OJ billing recurring-charge instance vendors', instanceVendorError)
      return NextResponse.json({ error: 'Failed to load billing vendor candidates' }, { status: 500 })
    }
    for (const row of instanceVendors || []) {
      if (row?.vendor_id) vendorIds.add(String(row.vendor_id))
    }

    // Vendors with failed runs for this period (retry), and runs left at
    // 'processing'. A run cut short part-way through a client (a timeout) never
    // gets the chance to mark itself failed, and its entries are locked at
    // billing_pending, so none of the queries above would find that client
    // again: the next weekday's run would finish the pass without it. The loop
    // below already knows what to do with such a run: it stands down if the run
    // is still in flight, and picks it up once it is provably dead.
    const { data: failedRuns } = await supabase
      .from('oj_billing_runs')
      .select('vendor_id')
      .eq('period_yyyymm', period.period_yyyymm)
      .in('status', ['failed', 'processing'])
      .limit(10000)

    for (const row of failedRuns || []) {
      if (row?.vendor_id) vendorIds.add(String(row.vendor_id))
    }
  }

  // The 8th or later and last month's pass never finished: give up on it, say
  // so once, and bill nothing. Only a scheduled, real, every-client run gets
  // here (see tracksPass above); the record remembers that the alert went.
  if (passDecision.action === 'alert_unfinished') {
    const unbilled = await reportUnfinishedBillingPass(supabase, {
      billedMonth: period.period_yyyymm,
      record: passRecord,
      candidateVendorIds: [...vendorIds],
    })
    return NextResponse.json({
      skipped: true,
      reason: passDecision.reason,
      period: period.period_yyyymm,
      alerted: true,
      ...unbilled,
    })
  }

  if (dryRun) {
    const previews: any[] = []
    for (const vendorId of vendorIds) {
      const { data: vendor, error: vendorError } = await supabase
        .from('invoice_vendors')
        .select('id, name, email, contact_name, payment_terms, is_active')
        .eq('id', vendorId)
        .maybeSingle()

      if (vendorError || !vendor) {
        previews.push({
          vendor_id: vendorId,
          would_invoice: false,
          reason: vendorError?.message || 'Vendor not found',
        })
        continue
      }

      if (vendor.is_active === false) {
        previews.push({
          vendor_id: vendorId,
          vendor_name: vendor.name || '',
          would_invoice: false,
          reason: INACTIVE_CLIENT_SKIP_REASON,
        })
        continue
      }

      try {
        const previewResult = await buildDryRunPreview({
          supabase,
          vendorId,
          vendor,
          period,
          invoiceDate,
        })
        previews.push(previewResult)
      } catch (err) {
        previews.push({
          vendor_id: vendorId,
          vendor_name: vendor?.name || '',
          would_invoice: false,
          reason: err instanceof Error ? err.message : 'Failed to build preview',
        })
      }
    }

    return NextResponse.json({
      dry_run: true,
      period: period.period_yyyymm,
      invoice_date: invoiceDate,
      vendors: previews,
    })
  }

  const results = {
    period: period.period_yyyymm,
    invoice_date: invoiceDate,
    processed: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    vendors: [] as Array<{
      vendor_id: string
      vendor_name?: string
      status: 'sent' | 'skipped' | 'failed'
      invoice_id?: string
      invoice_number?: string
      error?: string
    }>,
  }

  for (const vendorId of vendorIds) {
    results.processed++
    let vendorNameForAlert: string | undefined
    try {
      // Load vendor
      const { data: vendor, error: vendorError } = await supabase
        .from('invoice_vendors')
        .select('id, name, email, contact_name, payment_terms, is_active')
        .eq('id', vendorId)
        .single()
      if (vendorError || !vendor) throw new Error(vendorError?.message || 'Vendor not found')
      vendorNameForAlert = vendor.name || undefined

      // A deactivated client is never billed, by schedule or by force. Its
      // recurring charges are ended when it is deactivated, but anything left
      // queued must not turn into an invoice for a client we no longer work for.
      if (vendor.is_active === false) {
        results.skipped++
        results.vendors.push({
          vendor_id: vendorId,
          vendor_name: vendor.name || undefined,
          status: 'skipped',
          error: INACTIVE_CLIENT_SKIP_REASON,
        })
        continue
      }

      // Create or load billing run (idempotency)
      let billingRun: any | null = null
      let billingRunCreatedByThisInvocation = false
      try {
        const { data: created, error: createError } = await supabase
          .from('oj_billing_runs')
          .insert({
            vendor_id: vendorId,
            period_yyyymm: period.period_yyyymm,
            period_start: period.period_start,
            period_end: period.period_end,
            status: 'processing',
          })
          .select('*')
          .single()

        if (createError) {
          const { data: existing, error: existingError } = await supabase
            .from('oj_billing_runs')
            .select('*')
            .eq('vendor_id', vendorId)
            .eq('period_yyyymm', period.period_yyyymm)
            .single()

          if (existingError || !existing) {
            throw new Error(createError.message || existingError?.message || 'Failed to create or load billing run')
          }

          billingRun = existing
        } else {
          billingRun = created
          billingRunCreatedByThisInvocation = true
        }
      } catch (err) {
        throw err instanceof Error ? err : new Error('Failed to initialise billing run')
      }

      if (!billingRun) throw new Error('Failed to initialise billing run')

      if (billingRun.status === 'sent') {
        results.skipped++
        results.vendors.push({ vendor_id: vendorId, status: 'skipped', invoice_id: billingRun.invoice_id || undefined })
        continue
      }

      // A second invocation (cron double-fire, or ?force=true while the
      // scheduled run is in flight) hits the unique (vendor_id, period_yyyymm)
      // constraint and loads the FIRST run's row. If that run is still working,
      // its rows are locked at billing_pending but its invoice_id is not yet
      // persisted, so the stranded-pending release below would unlock them and
      // both invocations would invoice the same work. Stand down instead: only
      // touch a 'processing' run once it is provably dead.
      if (shouldSkipConcurrentBillingRun({
        createdByThisInvocation: billingRunCreatedByThisInvocation,
        status: billingRun.status,
        invoiceId: billingRun.invoice_id,
        startedAt: billingRun.run_started_at || billingRun.created_at,
      })) {
        results.skipped++
        results.vendors.push({
          vendor_id: vendorId,
          status: 'skipped',
          error: 'A billing run for this client and period is already in flight',
        })
        continue
      }

      // Recover invoice_id if the run created an invoice but crashed before persisting the linkage.
      if (!billingRun.invoice_id) {
        const { data: recoveredInvoice } = await supabase
          .from('invoices')
          .select('id')
          .eq('vendor_id', vendorId)
          .eq('reference', `OJ Projects ${period.period_yyyymm}`)
          .order('display_order', { ascending: true, foreignTable: 'invoice_line_items' })
          .ilike('internal_notes', `%${billingRun.id}%`)
          .is('deleted_at', null)
          .neq('status', 'void')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()

        if (recoveredInvoice?.id) {
          billingRun.invoice_id = recoveredInvoice.id
          const { data: updatedBillingRun, error: billingRunUpdateError } = await supabase
            .from('oj_billing_runs')
            .update({ invoice_id: recoveredInvoice.id, updated_at: new Date().toISOString() })
            .eq('id', billingRun.id)
            .select('id')
            .maybeSingle()

          if (billingRunUpdateError) {
            throw new Error(`Failed to persist recovered invoice link on billing run: ${billingRunUpdateError.message}`)
          }

          if (!updatedBillingRun) {
            throw new Error('Billing run not found while persisting recovered invoice link')
          }
        }
      }

      // A run whose invoice has since been voided or deleted holds nothing: the
      // client was never charged for that work. Put its rows back in the queue,
      // cut the link, and carry on as a run with no invoice, so this pass bills
      // the work afresh. Without this the next weekday's retry would email the
      // void invoice to the client.
      if (billingRun.invoice_id) {
        const { data: heldInvoice, error: heldInvoiceError } = await supabase
          .from('invoices')
          .select('id, status, deleted_at')
          .eq('id', billingRun.invoice_id)
          .maybeSingle()
        if (heldInvoiceError) throw new Error(heldInvoiceError.message)

        if (isInvoiceGoneForBilling(heldInvoice)) {
          await releaseRowsHeldByRun(supabase, billingRun.id)
          await updateBillingRunById(supabase, billingRun.id, {
            invoice_id: null,
            status: 'processing',
            selected_entry_ids: null,
            carried_forward_inc_vat: null,
            error_message: null,
            updated_at: new Date().toISOString(),
          })
          billingRun.invoice_id = null
        }
      }

      // If an invoice exists for this run, attempt to send/reconcile it and avoid duplicates.
      if (billingRun.invoice_id) {
        const loaded = await loadInvoiceWithDetails(supabase, billingRun.invoice_id)
        if ('error' in loaded) throw new Error(loaded.error)
        const invoice = loaded.invoice

        if (!isGraphConfigured()) {
          await updateBillingRunById(supabase, billingRun.id, {
            status: 'failed',
            error_message: 'Email service is not configured',
            updated_at: new Date().toISOString(),
          })

          results.failed++
          results.vendors.push({
            vendor_id: vendorId,
            status: 'failed',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            error: 'Email service is not configured',
          })
          continue
        }

        const recipients = await resolveVendorInvoiceRecipients(supabase, vendorId, vendor.email)
        if ('error' in recipients) throw new Error(recipients.error)
        if (!recipients.to) throw new Error('No invoice recipient email configured (primary contact or vendor email)')

        // If already sent/paid (or sent and then written off), just reconcile entries + run status
        if (['sent', 'paid', 'overdue', 'partially_paid', 'written_off'].includes(String(invoice.status))) {
          const nextStatus = invoice.status === 'paid' ? 'paid' : 'billed'
          const updatePayload: any =
            nextStatus === 'paid'
              ? { status: 'paid', invoice_id: invoice.id, billed_at: new Date().toISOString(), paid_at: new Date().toISOString(), updated_at: new Date().toISOString() }
              : { status: 'billed', invoice_id: invoice.id, billed_at: new Date().toISOString(), updated_at: new Date().toISOString() }

          await throwOnMutationError(
            supabase
              .from('oj_entries')
              .update(updatePayload)
              .eq('billing_run_id', billingRun.id)
              .eq('billable', true)
              .eq('status', 'billing_pending'),
            `Failed to reconcile OJ entry statuses for billing run ${billingRun.id}`
          )

          await throwOnMutationError(
            supabase
              .from('oj_recurring_charge_instances')
              .update(updatePayload)
              .eq('billing_run_id', billingRun.id)
              .eq('status', 'billing_pending'),
            `Failed to reconcile OJ recurring instance statuses for billing run ${billingRun.id}`
          )

          await updateBillingRunById(supabase, billingRun.id, {
            status: 'sent',
            error_message: null,
            run_finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })

          results.sent++
          results.vendors.push({ vendor_id: vendorId, status: 'sent', invoice_id: invoice.id, invoice_number: invoice.invoice_number })
          continue
        }

        // Only a draft is ever emailed from here. Anything else (a status this
        // run does not recognise) is left for a person rather than sent.
        if (String(invoice.status) !== 'draft') {
          const message = `Invoice ${invoice.invoice_number} is ${invoice.status}, so it was not emailed. Check it by hand.`
          await updateBillingRunById(supabase, billingRun.id, {
            status: 'failed',
            error_message: message,
            run_finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          results.failed++
          results.vendors.push({
            vendor_id: vendorId,
            status: 'failed',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            error: message,
          })
          continue
        }

        const shouldAttachTimesheet =
          String(invoice.internal_notes || '').includes(OJ_TIMESHEET_MARKER) ||
          String(invoice.notes || '').includes('Full breakdown attached as Timesheet PDF.')

        let additionalAttachments: Array<{ name: string; contentType: string; buffer: Buffer }> | undefined
        if (shouldAttachTimesheet) {
          // Rates and VAT are needed as well as the cap, because the timesheet
          // notes value carried-forward work through the same helpers the
          // billing engine uses, and those fall back to the client's settings.
          const { data: settings } = await supabase
            .from('oj_vendor_billing_settings')
            .select('billing_mode, monthly_cap_inc_vat, hourly_rate_ex_vat, mileage_rate, vat_rate')
            .eq('vendor_id', vendorId)
            .maybeSingle()

          const billingMode: 'full' | 'cap' = settings?.billing_mode === 'cap' ? 'cap' : 'full'
          const capIncVat = billingMode === 'cap' && typeof settings?.monthly_cap_inc_vat === 'number' ? settings.monthly_cap_inc_vat : null
          const carriedForwardIncVat = typeof billingRun?.carried_forward_inc_vat === 'number' ? billingRun.carried_forward_inc_vat : null

          const { data: runEntries, error: runEntriesError } = await supabase
            .from('oj_entries')
            .select(
              `
              *,
              project:oj_projects(
                id,
                project_code,
                project_name
              ),
              work_type:oj_work_types(
                id,
                name
              )
            `
            )
            .eq('billing_run_id', billingRun.id)
            .eq('billable', true)
            .order('entry_date', { ascending: true })
            .order('created_at', { ascending: true })
            .limit(10000)

          if (runEntriesError) throw new Error(runEntriesError.message)

          const selectedOneOffEntries = (runEntries || []).filter((e: any) => e.entry_type === 'one_off')
          const selectedMileageEntries = (runEntries || []).filter((e: any) => e.entry_type === 'mileage')
          const selectedTimeEntries = (runEntries || []).filter((e: any) => e.entry_type === 'time')

          const timesheetNotes = buildInvoiceNotes({
            period_start: String(billingRun.period_start),
            period_end: String(billingRun.period_end),
            selectedTimeEntries,
            selectedMileageEntries,
            selectedOneOffEntries,
            includeEntryDetails: true,
            billingMode,
            capIncVat,
            carriedForwardIncVat,
            carriedForwardRecurringInstances: [],
            carriedForwardMileageEntries: [],
            carriedForwardTimeEntries: [],
            carriedForwardOneOffEntries: [],
            settings,
          })

          const timesheetPdf = await generateOjTimesheetPDF({
            invoiceNumber: invoice.invoice_number,
            vendorName: vendor.name,
            periodStart: String(billingRun.period_start),
            periodEnd: String(billingRun.period_end),
            notesText: timesheetNotes,
          })

          additionalAttachments = [
            {
              name: `timesheet-${invoice.invoice_number}.pdf`,
              contentType: 'application/pdf',
              buffer: timesheetPdf,
            },
          ]
        }

        // Worded after the attachment is built, so the email only says the
        // timesheet is attached when it is. What the invoice itself carries is
        // read from the notes on this draft, which an earlier attempt wrote.
        // The subject must not vary between attempts: it is part of the send
        // claim below, which is what stops a retry emailing the client twice.
        const { subject, body } = buildOjMonthlyInvoiceEmail({
          firstName: await resolveInvoiceGreetingName(supabase, vendorId),
          invoiceNumber: invoice.invoice_number,
          periodDate: String(billingRun.period_start),
          balance: invoiceBalanceDue(invoice),
          dueDate: invoice.due_date,
          notes: invoice.notes,
          timesheetAttached: Boolean(additionalAttachments?.length),
        })

        const { claimKey, claimHash } = buildOjInvoiceSendClaimParams({
          invoiceId: invoice.id,
          billingRunId: billingRun.id,
          to: recipients.to,
          cc: recipients.cc,
          subject
        })
        const sendClaim = await claimIdempotencyKey(supabase, claimKey, claimHash, 24 * 180)
        if (sendClaim.state === 'conflict') {
          await updateBillingRunById(supabase, billingRun.id, {
            status: 'failed',
            error_message: 'Invoice email idempotency conflict; manual reconciliation required.',
            run_finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          })

          results.failed++
          results.vendors.push({
            vendor_id: vendorId,
            status: 'failed',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            error: 'Invoice email idempotency conflict'
          })
          continue
        }
        if (sendClaim.state === 'in_progress') {
          results.skipped++
          results.vendors.push({
            vendor_id: vendorId,
            status: 'skipped',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            error: 'Invoice email already being processed by another run'
          })
          continue
        }

        if (sendClaim.state === 'replay' && ojSendOutcomeWasUnknown(sendClaim.response)) {
          results.skipped++
          results.vendors.push({
            vendor_id: vendorId,
            status: 'skipped',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            error: OJ_UNKNOWN_SEND_MESSAGE
          })
          continue
        }

        let claimHeld = sendClaim.state === 'claimed'
        const skipEmailSend = sendClaim.state === 'replay'
        // The copies the email actually went to, for the log below. A blocked address is left
        // off by the sender and must not be logged as sent to.
        let copiedTo: string[] = []

        if (!skipEmailSend) {
          const sendRes = await sendInvoiceEmail(invoice, recipients.to, subject, body, recipients.cc, additionalAttachments, { emailKind: 'invoice' })
          copiedTo = sendRes.ccKept ?? []
          if (!sendRes.success) {
            if (claimHeld) {
              try {
                if (sendRes.uncertain) {
                  await persistIdempotencyResponse(supabase, claimKey, claimHash, {
                    state: OJ_SEND_OUTCOME_UNKNOWN,
                    error: sendRes.error ?? null,
                    attempted_at: new Date().toISOString(),
                  }, 24 * 180)
                } else {
                  await releaseIdempotencyClaim(supabase, claimKey, claimHash)
                }
              } catch (releaseError) {
                console.error('Failed to settle OJ billing invoice send claim:', releaseError)
              }
              claimHeld = false
            }

            await updateBillingRunById(supabase, billingRun.id, {
              status: 'failed',
              error_message: sendRes.uncertain ? OJ_UNKNOWN_SEND_MESSAGE : sendRes.error || 'Failed to send invoice email',
              updated_at: new Date().toISOString(),
            })

            results.failed++
            results.vendors.push({
              vendor_id: vendorId,
              status: 'failed',
              invoice_id: invoice.id,
              invoice_number: invoice.invoice_number,
              error: sendRes.uncertain ? OJ_UNKNOWN_SEND_MESSAGE : sendRes.error || 'Failed to send invoice email',
            })
            continue
          }
        }

        const { data: sentInvoiceRow, error: sentInvoiceError } = await supabase
          .from('invoices')
          .update(buildInvoiceSentUpdate(recipients.to))
          .eq('id', invoice.id)
          .eq('status', 'draft')
          .select('id')
          .maybeSingle()

        let invoiceFinalized = Boolean(sentInvoiceRow)

        if (sentInvoiceError) {
          if (claimHeld) {
            try {
              await persistIdempotencyResponse(
                supabase,
                claimKey,
                claimHash,
                {
                  state: 'processed_with_error',
                  invoice_id: invoice.id,
                  billing_run_id: billingRun.id,
                  message: 'Invoice email sent but invoice status update failed'
                },
                24 * 180
              )
              claimHeld = false
            } catch (persistError) {
              console.error('Failed to persist OJ billing invoice send claim after send:', persistError)
            }
          }

          await updateBillingRunById(supabase, billingRun.id, {
            status: 'failed',
            error_message: 'Invoice email sent but invoice status update failed',
            run_finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })

          results.failed++
          results.vendors.push({
            vendor_id: vendorId,
            status: 'failed',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            error: 'Invoice email sent but invoice status update failed'
          })
          continue
        }

        if (!invoiceFinalized) {
          const { data: latestInvoice, error: latestInvoiceError } = await supabase
            .from('invoices')
            .select('status')
            .eq('id', invoice.id)
            .maybeSingle()

          if (!latestInvoiceError) {
            invoiceFinalized = ['sent', 'paid', 'overdue', 'partially_paid'].includes(String(latestInvoice?.status || ''))
          }

          if (latestInvoiceError || !invoiceFinalized) {
            if (claimHeld) {
              try {
                await persistIdempotencyResponse(
                  supabase,
                  claimKey,
                  claimHash,
                  {
                    state: 'processed_with_error',
                    invoice_id: invoice.id,
                    billing_run_id: billingRun.id,
                    message: 'Invoice email sent but invoice status update did not transition row'
                  },
                  24 * 180
                )
                claimHeld = false
              } catch (persistError) {
                console.error('Failed to persist OJ billing invoice send claim after status mismatch:', persistError)
              }
            }

            await settleWrite(
              supabase.from('invoice_email_logs').insert({
                invoice_id: invoice.id,
                sent_to: recipients.to,
                sent_by: 'system',
                subject,
                body: 'Invoice email sent, but invoice status update failed. Manual reconciliation required.',
                status: 'sent',
              }),
              {
                table: 'invoice_email_logs',
                what: 'Logging the sent invoice email after its status update failed',
                ids: { invoiceId: invoice.id, billingRunId: billingRun.id },
                note: 'the email itself was sent',
              }
            )

            await updateBillingRunById(supabase, billingRun.id, {
              status: 'failed',
              error_message: 'Invoice email sent but invoice status update failed',
              run_finished_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })

            results.failed++
            results.vendors.push({
              vendor_id: vendorId,
              status: 'failed',
              invoice_id: invoice.id,
              invoice_number: invoice.invoice_number,
              error: 'Invoice email sent but invoice status update failed'
            })
            continue
          }
        }

        if (!skipEmailSend) {
          // Log To + CC
          const { error: toLogError } = await supabase.from('invoice_email_logs').insert({
            invoice_id: invoice.id,
            sent_to: recipients.to,
            sent_by: 'system',
            subject,
            body: 'Automatically sent by OJ Projects monthly billing.',
            status: 'sent',
          })
          if (toLogError) {
            console.error('Failed to write OJ billing invoice send log (to):', toLogError)
          }
          for (const cc of copiedTo) {
            const { error: ccLogError } = await supabase.from('invoice_email_logs').insert({
              invoice_id: invoice.id,
              sent_to: cc,
              sent_by: 'system',
              subject,
              body: 'Automatically sent by OJ Projects monthly billing.',
              status: 'sent',
            })
            if (ccLogError) {
              console.error('Failed to write OJ billing invoice send log (cc):', ccLogError)
            }
          }
        }

        await throwOnMutationError(
          supabase
            .from('oj_entries')
            .update({
              status: 'billed',
              invoice_id: invoice.id,
              billed_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('billing_run_id', billingRun.id)
            .eq('billable', true)
            .eq('status', 'billing_pending'),
          `Failed to mark OJ entries as billed for billing run ${billingRun.id}`
        )

        await throwOnMutationError(
          supabase
            .from('oj_recurring_charge_instances')
            .update({
              status: 'billed',
              invoice_id: invoice.id,
              billed_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('billing_run_id', billingRun.id)
            .eq('status', 'billing_pending'),
          `Failed to mark OJ recurring instances as billed for billing run ${billingRun.id}`
        )

        await updateBillingRunById(supabase, billingRun.id, {
          status: 'sent',
          error_message: null,
          run_finished_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })

        if (claimHeld) {
          try {
            await persistIdempotencyResponse(
              supabase,
              claimKey,
              claimHash,
              {
                state: 'sent',
                invoice_id: invoice.id,
                billing_run_id: billingRun.id,
                sent_to: recipients.to
              },
              24 * 180
            )
            claimHeld = false
          } catch (persistError) {
            console.error('Failed to persist OJ billing invoice send idempotency response:', persistError)
          }
        }

        results.sent++
        results.vendors.push({ vendor_id: vendorId, status: 'sent', invoice_id: invoice.id, invoice_number: invoice.invoice_number })
        continue
      }

      // If the run has no invoice and has stranded pending items (e.g. crash before invoice creation),
      // unlock them so they can be billed on the next attempt.
      const { data: strandedPending, error: strandedError } = await supabase
        .from('oj_entries')
        .select('id')
        .eq('billing_run_id', billingRun.id)
        .eq('status', 'billing_pending')
        .limit(10000)
      if (strandedError) throw new Error(strandedError.message)

      const { data: strandedRecurring, error: strandedRecurringError } = await supabase
        .from('oj_recurring_charge_instances')
        .select('id')
        .eq('billing_run_id', billingRun.id)
        .eq('status', 'billing_pending')
        .limit(10000)
      if (strandedRecurringError) throw new Error(strandedRecurringError.message)

      const hasStranded = (strandedPending?.length ?? 0) > 0 || (strandedRecurring?.length ?? 0) > 0
      if (hasStranded) {
        await throwOnMutationError(
          supabase
            .from('oj_entries')
            .update({ status: 'unbilled', billing_run_id: null, updated_at: new Date().toISOString() })
            .eq('billing_run_id', billingRun.id)
            .eq('status', 'billing_pending'),
          `Failed to unlock stranded OJ entries for billing run ${billingRun.id}`
        )

        await throwOnMutationError(
          supabase
            .from('oj_recurring_charge_instances')
            .update({ status: 'unbilled', billing_run_id: null, updated_at: new Date().toISOString() })
            .eq('billing_run_id', billingRun.id)
            .eq('status', 'billing_pending'),
          `Failed to unlock stranded OJ recurring instances for billing run ${billingRun.id}`
        )

        await updateBillingRunById(supabase, billingRun.id, {
          status: 'processing',
          selected_entry_ids: null,
          carried_forward_inc_vat: null,
          error_message: null,
          updated_at: new Date().toISOString(),
        })
      }

      // Load billing settings
      const { data: settings } = await supabase
        .from('oj_vendor_billing_settings')
        .select('*')
        .eq('vendor_id', vendorId)
        .maybeSingle()

      const billingMode: 'full' | 'cap' = settings?.billing_mode === 'cap' ? 'cap' : 'full'
      const capIncVat = billingMode === 'cap' && typeof settings?.monthly_cap_inc_vat === 'number' ? settings.monthly_cap_inc_vat : null
      const statementMode = !!settings?.statement_mode

      // Load recurring charge definitions (active)
      const { data: recurringChargeDefs, error: recurringError } = await supabase
        .from('oj_vendor_recurring_charges')
        .select('*')
        .eq('vendor_id', vendorId)
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true })
      if (recurringError) throw new Error(recurringError.message)

      // Ensure recurring charge instances exist for this billing period (idempotent insert).
      // Quarterly and annual charges only produce an instance when they are due.
      if ((recurringChargeDefs?.length ?? 0) > 0) {
        const lastChargedPeriodStarts = await loadLastChargedPeriodStarts(supabase, vendorId, period.period_start)

        const instancePayload = (recurringChargeDefs || []).flatMap((c: any) => {
          const chargePeriod = getRecurringChargePeriod(
            String(c.frequency || 'monthly'),
            period,
            lastChargedPeriodStarts.get(String(c.id)) ?? null
          )
          if (!chargePeriod) return []
          const coverage = getFinalRecurringCoverage(String(c.frequency || 'monthly'), chargePeriod, Number(c.amount_ex_vat || 0), c.end_date)
          if (!coverage) return []
          return [{
            vendor_id: vendorId,
            recurring_charge_id: c.id,
            period_yyyymm: chargePeriod.period_yyyymm,
            period_start: chargePeriod.period_start,
            period_end: chargePeriod.period_end,
            coverage_start: coverage.start,
            coverage_end: coverage.end,
            description_snapshot: coverage.isProrated ? `${c.description} (final charge, prorated through ${coverage.end})` : String(c.description || ''),
            amount_ex_vat_snapshot: coverage.amountExVat,
            vat_rate_snapshot: Number(c.vat_rate || 0),
            sort_order_snapshot: Number(c.sort_order || 0),
          }]
        })

        if (instancePayload.length > 0) {
          const { error: instanceUpsertError } = await supabase
            .from('oj_recurring_charge_instances')
            .upsert(instancePayload, {
              onConflict: 'vendor_id,recurring_charge_id,period_yyyymm',
              ignoreDuplicates: true,
            })

          if (instanceUpsertError) throw new Error(instanceUpsertError.message)
        }
      }

      // Load eligible recurring charge instances (including older carry-forward items)
      const { data: eligibleRecurringInstances, error: recurringInstanceError } = await supabase
        .from('oj_recurring_charge_instances')
        .select('*, recurring_charge:oj_vendor_recurring_charges(is_active)')
        .eq('vendor_id', vendorId)
        .eq('status', 'unbilled')
        .lte('period_end', period.period_end)
        .order('period_end', { ascending: true })
        .order('sort_order_snapshot', { ascending: true })
        .order('created_at', { ascending: true })
        .limit(10000)

      if (recurringInstanceError) throw new Error(recurringInstanceError.message)
      const activeEligibleRecurringInstances = (eligibleRecurringInstances || []).filter(isRecurringInstanceActive)

      // Load eligible entries
      const { data: eligibleEntries, error: entriesError } = await supabase
        .from('oj_entries')
        .select(
          `
          *,
          project:oj_projects(
            id,
            project_code,
            project_name
          ),
          work_type:oj_work_types(
            id,
            name
          )
        `
        )
        .eq('vendor_id', vendorId)
        .eq('status', 'unbilled')
        .eq('billable', true)
        .lte('entry_date', period.period_end)
        .order('entry_date', { ascending: true })
        .order('created_at', { ascending: true })
        .limit(10000)
      if (entriesError) throw new Error(entriesError.message)

      const oneOffEntries = (eligibleEntries || []).filter((e: any) => e.entry_type === 'one_off')
      const mileageEntries = (eligibleEntries || []).filter((e: any) => e.entry_type === 'mileage')
      const timeEntries = (eligibleEntries || []).filter((e: any) => e.entry_type === 'time')

      const selectedRecurringInstances: any[] = []
      const selectedOneOff: any[] = []
      const selectedMileage: any[] = []
      const selectedTime: any[] = []

      const skippedRecurringInstances: any[] = []
      const skippedOneOff: any[] = []
      const skippedMileage: any[] = []
      const skippedTime: any[] = []

      const capSelector = createCapSelector({
        billingMode,
        capIncVat,
        statementMode,
        settings,
        periodYyyymm: period.period_yyyymm,
        selected: { recurring: selectedRecurringInstances, oneOff: selectedOneOff, mileage: selectedMileage, time: selectedTime },
      })

      for (const c of activeEligibleRecurringInstances || []) {
        if (!capSelector.include(selectedRecurringInstances, c)) skippedRecurringInstances.push(c)
      }

      for (const e of oneOffEntries) {
        if (!capSelector.include(selectedOneOff, e)) skippedOneOff.push(e)
      }

      for (const e of mileageEntries) {
        if (!capSelector.include(selectedMileage, e)) skippedMileage.push(e)
      }

      for (const e of timeEntries) {
        if (!capSelector.include(selectedTime, e)) skippedTime.push(e)
      }

      await applyPartialSplit({
        supabase,
        persist: true,
        billingMode,
        capIncVat,
        runningIncVat: capSelector.runningIncVatForSplit(),
        settings,
        selectedRecurringInstances,
        skippedRecurringInstances,
        selectedMileageEntries: selectedMileage,
        skippedMileageEntries: skippedMileage,
        selectedTimeEntries: selectedTime,
        skippedTimeEntries: skippedTime,
      })

      let statementBalanceBefore: number | null = null
      if (statementMode && billingMode === 'cap' && capIncVat != null && capIncVat > 0) {
        const summary = await computeStatementBalanceBefore({
          supabase,
          vendorId,
          settings,
          selectedRecurringInstances,
          skippedRecurringInstances,
          selectedMileageEntries: selectedMileage,
          skippedMileageEntries: skippedMileage,
          selectedTimeEntries: selectedTime,
          skippedTimeEntries: skippedTime,
          selectedOneOffEntries: selectedOneOff,
          skippedOneOffEntries: skippedOneOff,
        })
        statementBalanceBefore = summary.balanceBefore
      }

      const carriedForwardIncVat =
        billingMode === 'cap'
          ? roundMoney(
            (skippedRecurringInstances || []).reduce((acc: number, item: any) => {
              const exVat = roundMoney(Number(item.amount_ex_vat_snapshot || 0))
              const vatRate = Number(item.vat_rate_snapshot || 0)
              return acc + moneyIncVat(exVat, vatRate)
            }, 0) +
            (skippedOneOff || []).reduce((acc: number, item: any) => {
              const charge = getEntryCharge(item, settings)
              return acc + charge.incVat
            }, 0) +
            (skippedMileage || []).reduce((acc: number, item: any) => {
              return acc + getEntryCharge(item, settings).incVat
            }, 0) +
            (skippedTime || []).reduce((acc: number, item: any) => {
              const minutes = Number(item.duration_minutes_rounded || 0)
              const hours = minutes / 60
              const rate = resolveRate(item.hourly_rate_ex_vat_snapshot, settings?.hourly_rate_ex_vat, DEFAULT_HOURLY_RATE_EX_VAT)
              const vatRate = Number(item.vat_rate_snapshot ?? settings?.vat_rate ?? 20)
              return acc + moneyIncVat(roundMoney(hours * rate), vatRate)
            }, 0)
          )
          : null

      const selectedEntryIds = Array.from(
        new Set([...selectedOneOff, ...selectedMileage, ...selectedTime].map((e: any) => String(e.id)))
      )
      const selectedRecurringInstanceIds = Array.from(
        new Set((selectedRecurringInstances || []).map((c: any) => String(c.id)))
      )

      await updateBillingRunById(supabase, billingRun.id, {
        selected_entry_ids: selectedEntryIds,
        carried_forward_inc_vat: carriedForwardIncVat,
        updated_at: new Date().toISOString(),
      })

      // If nothing selected and nothing eligible, mark run sent (no invoice).
      const hasAnyEligible = (activeEligibleRecurringInstances?.length || 0) > 0 || (eligibleEntries?.length || 0) > 0
      const hasAnySelected = selectedRecurringInstances.length + selectedOneOff.length + selectedMileage.length + selectedTime.length > 0

      if (!hasAnySelected) {
        if (hasAnyEligible && billingMode === 'cap') {
          await updateBillingRunById(supabase, billingRun.id, {
            status: 'failed',
            error_message: 'Nothing could be billed within the monthly cap. Increase the cap or reduce charges.',
            run_finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })

          results.failed++
          results.vendors.push({ vendor_id: vendorId, status: 'failed', error: 'Nothing could be billed within the monthly cap.' })
          continue
        }

        await updateBillingRunById(supabase, billingRun.id, {
          status: 'sent',
          invoice_id: null,
          error_message: null,
          run_finished_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })

        results.skipped++
        results.vendors.push({ vendor_id: vendorId, status: 'skipped' })
        continue
      }

      await lockRowsForBillingRunOrThrow({
        supabase,
        table: 'oj_entries',
        ids: selectedEntryIds,
        billingRunId: billingRun.id,
        context: `Failed to lock selected OJ entries for billing run ${billingRun.id}.`,
      })

      await lockRowsForBillingRunOrThrow({
        supabase,
        table: 'oj_recurring_charge_instances',
        ids: selectedRecurringInstanceIds,
        billingRunId: billingRun.id,
        context: `Failed to lock selected OJ recurring instances for billing run ${billingRun.id}.`,
      })

      // Build invoice line items
      let lineItems: Array<{
        catalog_item_id: string | null
        description: string
        quantity: number
        unit_price: number
        discount_percentage: number
        vat_rate: number
      }> = []

      if (statementMode) {
        lineItems.push(
          ...buildStatementLineItems({
            selectedRecurringInstances,
            selectedOneOffEntries: selectedOneOff,
            selectedMileageEntries: selectedMileage,
            selectedTimeEntries: selectedTime,
            settings,
          })
        )
      } else {
        lineItems.push(
          ...buildDetailedLineItems({
            selectedRecurringInstances,
            selectedOneOffEntries: selectedOneOff,
            selectedMileageEntries: selectedMileage,
            selectedTimeEntries: selectedTime,
            settings,
            periodYyyymm: period.period_yyyymm,
          })
        )
      }

      if (lineItems.length === 0) {
        throw new Error('No invoice line items generated')
      }

      let totals = calculateInvoiceTotals(lineItems, 0)
      if (statementMode && billingMode === 'cap' && capIncVat != null && capIncVat > 0 && statementBalanceBefore != null) {
        const targetIncVat = roundMoney(Math.min(statementBalanceBefore, capIncVat))
        const adjusted = applyStatementCapTopUp({
          lineItems,
          totals,
          targetIncVat,
          vatRate: Number(settings?.vat_rate ?? 20),
        })
        lineItems = adjusted.lineItems
        totals = adjusted.totals
      }

      // Generate invoice number
      const { data: seqData, error: seqError } = await supabase
        .rpc('get_and_increment_invoice_series', { p_series_code: 'INV' })
        .single()

      if (seqError) throw new Error('Failed to generate invoice number')
      const nextSequence = (seqData as any)?.next_sequence
      const encoded = (Number(nextSequence) + 5000).toString(36).toUpperCase().padStart(5, '0')
      const invoiceNumber = `INV-${encoded}`

      // Net-7 house default, as above.
      const paymentTerms = typeof vendor.payment_terms === 'number' ? vendor.payment_terms : DEFAULT_PAYMENT_TERMS_DAYS
      const dueDate = addDaysIsoDate(invoiceDate, paymentTerms)

      const notesFull = buildInvoiceNotes({
        period_start: period.period_start,
        period_end: period.period_end,
        selectedTimeEntries: selectedTime,
        selectedMileageEntries: selectedMileage,
        selectedOneOffEntries: selectedOneOff,
        includeEntryDetails: true,
        billingMode,
        capIncVat,
        carriedForwardIncVat,
        carriedForwardRecurringInstances: skippedRecurringInstances,
        carriedForwardMileageEntries: skippedMileage,
        carriedForwardTimeEntries: skippedTime,
        carriedForwardOneOffEntries: skippedOneOff,
        settings,
      })

      const notesCompact = buildInvoiceNotes({
        period_start: period.period_start,
        period_end: period.period_end,
        selectedTimeEntries: selectedTime,
        selectedMileageEntries: selectedMileage,
        selectedOneOffEntries: selectedOneOff,
        includeEntryDetails: false,
        billingMode,
        capIncVat,
        carriedForwardIncVat,
        carriedForwardRecurringInstances: skippedRecurringInstances,
        carriedForwardMileageEntries: skippedMileage,
        carriedForwardTimeEntries: skippedTime,
        carriedForwardOneOffEntries: skippedOneOff,
        settings,
      })

      let notes = ''
      let internalNotes = ''
      let attachTimesheet = false

      if (statementMode) {
        notes = await buildStatementNotes({
          supabase,
          vendorId,
          period_start: period.period_start,
          period_end: period.period_end,
          invoiceDate,
          capIncVat,
          settings,
          selectedRecurringInstances,
          skippedRecurringInstances,
          selectedMileageEntries: selectedMileage,
          skippedMileageEntries: skippedMileage,
          selectedTimeEntries: selectedTime,
          skippedTimeEntries: skippedTime,
          invoiceTotalIncVat: totals.totalAmount,
        })

        internalNotes = `Auto-generated by OJ Projects billing run ${billingRun.id} (${period.period_yyyymm}). Statement mode.`
      } else {
        attachTimesheet = notesFull.length > OJ_INVOICE_NOTES_MAX_CHARS
        notes = attachTimesheet ? `${notesCompact}\n\nFull breakdown attached as Timesheet PDF.` : notesFull
        internalNotes = attachTimesheet
          ? `Auto-generated by OJ Projects billing run ${billingRun.id} (${period.period_yyyymm}). ${OJ_TIMESHEET_MARKER}`
          : `Auto-generated by OJ Projects billing run ${billingRun.id} (${period.period_yyyymm}).`
      }

      const invoiceData = {
        invoice_number: invoiceNumber,
        vendor_id: vendorId,
        invoice_date: invoiceDate,
        due_date: dueDate,
        reference: `OJ Projects ${period.period_yyyymm}`,
        invoice_discount_percentage: 0,
        subtotal_amount: totals.subtotalBeforeInvoiceDiscount,
        discount_amount: totals.invoiceDiscountAmount,
        vat_amount: totals.vatAmount,
        total_amount: totals.totalAmount,
        notes,
        internal_notes: internalNotes,
        status: 'draft',
      }

      const { data: createdInvoice, error: createInvoiceError } = await supabase.rpc('create_invoice_transaction', {
        p_invoice_data: invoiceData,
        p_line_items: lineItems,
      })

      if (createInvoiceError || !createdInvoice) {
        // Revert locked entries so they can be re-billed later
        if (selectedEntryIds.length > 0) {
          await updateSelectedRowsByIdsOrThrow({
            supabase,
            table: 'oj_entries',
            ids: selectedEntryIds,
            patch: { status: 'unbilled', billing_run_id: null, updated_at: new Date().toISOString() },
            expectedStatus: 'billing_pending',
            billingRunId: billingRun.id,
            context: `Failed to unlock OJ entries after invoice create failure for billing run ${billingRun.id}.`,
          })
        }
        if (selectedRecurringInstanceIds.length > 0) {
          await updateSelectedRowsByIdsOrThrow({
            supabase,
            table: 'oj_recurring_charge_instances',
            ids: selectedRecurringInstanceIds,
            patch: { status: 'unbilled', billing_run_id: null, updated_at: new Date().toISOString() },
            expectedStatus: 'billing_pending',
            billingRunId: billingRun.id,
            context: `Failed to unlock OJ recurring instances after invoice create failure for billing run ${billingRun.id}.`,
          })
        }
        throw new Error(createInvoiceError?.message || 'Failed to create invoice')
      }

      const invoiceId = (createdInvoice as any).id as string

      await updateBillingRunById(supabase, billingRun.id, {
        invoice_id: invoiceId,
        updated_at: new Date().toISOString(),
      })

      // If email not configured, leave invoice as draft + entries as billing_pending (retry later)
      if (!isGraphConfigured()) {
        await updateBillingRunById(supabase, billingRun.id, {
          status: 'failed',
          error_message: 'Email service is not configured',
          run_finished_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })

        results.failed++
        results.vendors.push({ vendor_id: vendorId, status: 'failed', invoice_id: invoiceId, invoice_number: invoiceNumber, error: 'Email service is not configured' })
        continue
      }

      const fullInvoiceRes = await loadInvoiceWithDetails(supabase, invoiceId)
      if ('error' in fullInvoiceRes) throw new Error(fullInvoiceRes.error)
      const fullInvoice = fullInvoiceRes.invoice

      const recipients = await resolveVendorInvoiceRecipients(supabase, vendorId, vendor.email)
      if ('error' in recipients) throw new Error(recipients.error)
      if (!recipients.to) {
        await updateBillingRunById(supabase, billingRun.id, {
          status: 'failed',
          error_message: 'No invoice recipient email configured (primary contact or vendor email)',
          run_finished_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })

        results.failed++
        results.vendors.push({ vendor_id: vendorId, status: 'failed', invoice_id: invoiceId, invoice_number: invoiceNumber, error: 'No invoice recipient email configured' })
        continue
      }

      let additionalAttachments: Array<{ name: string; contentType: string; buffer: Buffer }> | undefined
      if (attachTimesheet) {
        const timesheetPdf = await generateOjTimesheetPDF({
          invoiceNumber,
          vendorName: vendor.name,
          periodStart: period.period_start,
          periodEnd: period.period_end,
          notesText: notesFull,
        })

        additionalAttachments = [
          {
            name: `timesheet-${invoiceNumber}.pdf`,
            contentType: 'application/pdf',
            buffer: timesheetPdf,
          },
        ]
      }

      // Worded after the attachment is built, and from the notes stored on the
      // invoice, so the email promises only what this client is really sent: a
      // breakdown of hours and mileage when the notes carry one (an invoice for
      // recurring charges alone has none), the balance summary for a client on
      // a statement, and the timesheet only when it is attached. The subject is
      // the same on every attempt: it is part of the send claim below.
      const { subject, body } = buildOjMonthlyInvoiceEmail({
        firstName: await resolveInvoiceGreetingName(supabase, vendorId),
        invoiceNumber,
        periodDate: period.period_start,
        balance: invoiceBalanceDue(fullInvoice),
        dueDate: fullInvoice.due_date,
        notes: fullInvoice.notes,
        timesheetAttached: Boolean(additionalAttachments?.length),
      })

      const { claimKey, claimHash } = buildOjInvoiceSendClaimParams({
        invoiceId,
        billingRunId: billingRun.id,
        to: recipients.to,
        cc: recipients.cc,
        subject
      })
      const sendClaim = await claimIdempotencyKey(supabase, claimKey, claimHash, 24 * 180)
      if (sendClaim.state === 'conflict') {
        await updateBillingRunById(supabase, billingRun.id, {
          status: 'failed',
          error_message: 'Invoice email idempotency conflict; manual reconciliation required.',
          run_finished_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })

        results.failed++
        results.vendors.push({
          vendor_id: vendorId,
          status: 'failed',
          invoice_id: invoiceId,
          invoice_number: invoiceNumber,
          error: 'Invoice email idempotency conflict'
        })
        continue
      }
      if (sendClaim.state === 'in_progress') {
        results.skipped++
        results.vendors.push({
          vendor_id: vendorId,
          status: 'skipped',
          invoice_id: invoiceId,
          invoice_number: invoiceNumber,
          error: 'Invoice email already being processed by another run'
        })
        continue
      }

      if (sendClaim.state === 'replay' && ojSendOutcomeWasUnknown(sendClaim.response)) {
        results.skipped++
        results.vendors.push({
          vendor_id: vendorId,
          status: 'skipped',
          invoice_id: invoiceId,
          invoice_number: invoiceNumber,
          error: OJ_UNKNOWN_SEND_MESSAGE
        })
        continue
      }

      let claimHeld = sendClaim.state === 'claimed'
      const skipEmailSend = sendClaim.state === 'replay'
      // The copies the email actually went to, for the log below. A blocked address is left off
      // by the sender and must not be logged as sent to.
      let copiedTo: string[] = []

      if (!skipEmailSend) {
        const sendRes = await sendInvoiceEmail(fullInvoice, recipients.to, subject, body, recipients.cc, additionalAttachments, { emailKind: 'invoice' })
        copiedTo = sendRes.ccKept ?? []
        if (!sendRes.success) {
          if (claimHeld) {
            try {
              if (sendRes.uncertain) {
                await persistIdempotencyResponse(supabase, claimKey, claimHash, {
                  state: OJ_SEND_OUTCOME_UNKNOWN,
                  error: sendRes.error ?? null,
                  attempted_at: new Date().toISOString(),
                }, 24 * 180)
              } else {
                await releaseIdempotencyClaim(supabase, claimKey, claimHash)
              }
            } catch (releaseError) {
              console.error('Failed to settle OJ billing invoice send claim:', releaseError)
            }
            claimHeld = false
          }

          const sendFailure = sendRes.uncertain ? OJ_UNKNOWN_SEND_MESSAGE : sendRes.error || 'Failed to send invoice email'
          await updateBillingRunById(supabase, billingRun.id, {
            status: 'failed',
            error_message: sendFailure,
            run_finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })

          results.failed++
          results.vendors.push({ vendor_id: vendorId, status: 'failed', invoice_id: invoiceId, invoice_number: invoiceNumber, error: sendFailure })
          continue
        }
      }

      const { data: sentInvoiceRow, error: sentInvoiceError } = await supabase
        .from('invoices')
        .update(buildInvoiceSentUpdate(recipients.to))
        .eq('id', invoiceId)
        .eq('status', 'draft')
        .select('id')
        .maybeSingle()

      let invoiceFinalized = Boolean(sentInvoiceRow)

      if (sentInvoiceError) {
        if (claimHeld) {
          try {
            await persistIdempotencyResponse(
              supabase,
              claimKey,
              claimHash,
              {
                state: 'processed_with_error',
                invoice_id: invoiceId,
                billing_run_id: billingRun.id,
                message: 'Invoice email sent but invoice status update failed'
              },
              24 * 180
            )
            claimHeld = false
          } catch (persistError) {
            console.error('Failed to persist OJ billing invoice send claim after send:', persistError)
          }
        }

        await updateBillingRunById(supabase, billingRun.id, {
          status: 'failed',
          error_message: 'Invoice email sent but invoice status update failed',
          run_finished_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })

        results.failed++
        results.vendors.push({
          vendor_id: vendorId,
          status: 'failed',
          invoice_id: invoiceId,
          invoice_number: invoiceNumber,
          error: 'Invoice email sent but invoice status update failed'
        })
        continue
      }

      if (!invoiceFinalized) {
        const { data: latestInvoice, error: latestInvoiceError } = await supabase
          .from('invoices')
          .select('status')
          .eq('id', invoiceId)
          .maybeSingle()

        if (!latestInvoiceError) {
          invoiceFinalized = ['sent', 'paid', 'overdue', 'partially_paid'].includes(String(latestInvoice?.status || ''))
        }

        if (latestInvoiceError || !invoiceFinalized) {
          if (claimHeld) {
            try {
              await persistIdempotencyResponse(
                supabase,
                claimKey,
                claimHash,
                {
                  state: 'processed_with_error',
                  invoice_id: invoiceId,
                  billing_run_id: billingRun.id,
                  message: 'Invoice email sent but invoice status update did not transition row'
                },
                24 * 180
              )
              claimHeld = false
            } catch (persistError) {
              console.error('Failed to persist OJ billing invoice send claim after status mismatch:', persistError)
            }
          }

          await settleWrite(
            supabase.from('invoice_email_logs').insert({
              invoice_id: invoiceId,
              sent_to: recipients.to,
              sent_by: 'system',
              subject,
              body: 'Invoice email sent, but invoice status update failed. Manual reconciliation required.',
              status: 'sent',
            }),
            {
              table: 'invoice_email_logs',
              what: 'Logging the sent invoice email after its status update failed',
              ids: { invoiceId, billingRunId: billingRun.id },
              note: 'the email itself was sent',
            }
          )

          await updateBillingRunById(supabase, billingRun.id, {
            status: 'failed',
            error_message: 'Invoice email sent but invoice status update failed',
            run_finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })

          results.failed++
          results.vendors.push({
            vendor_id: vendorId,
            status: 'failed',
            invoice_id: invoiceId,
            invoice_number: invoiceNumber,
            error: 'Invoice email sent but invoice status update failed'
          })
          continue
        }
      }

      if (!skipEmailSend) {
        const { error: toLogError } = await supabase.from('invoice_email_logs').insert({
          invoice_id: invoiceId,
          sent_to: recipients.to,
          sent_by: 'system',
          subject,
          body: 'Automatically sent by OJ Projects monthly billing.',
          status: 'sent',
        })
        if (toLogError) {
          console.error('Failed to write OJ billing invoice send log (to):', toLogError)
        }
        for (const cc of copiedTo) {
          const { error: ccLogError } = await supabase.from('invoice_email_logs').insert({
            invoice_id: invoiceId,
            sent_to: cc,
            sent_by: 'system',
            subject,
            body: 'Automatically sent by OJ Projects monthly billing.',
            status: 'sent',
          })
          if (ccLogError) {
            console.error('Failed to write OJ billing invoice send log (cc):', ccLogError)
          }
        }
      }

      if (selectedEntryIds.length > 0) {
        await updateSelectedRowsByIdsOrThrow({
          supabase,
          table: 'oj_entries',
          ids: selectedEntryIds,
          patch: {
            status: 'billed',
            invoice_id: invoiceId,
            billed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          expectedStatus: 'billing_pending',
          billingRunId: billingRun.id,
          requireBillable: true,
          context: `Failed to mark selected OJ entries as billed for billing run ${billingRun.id}.`,
        })
      }

      if (selectedRecurringInstanceIds.length > 0) {
        await updateSelectedRowsByIdsOrThrow({
          supabase,
          table: 'oj_recurring_charge_instances',
          ids: selectedRecurringInstanceIds,
          patch: {
            status: 'billed',
            invoice_id: invoiceId,
            billed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          expectedStatus: 'billing_pending',
          billingRunId: billingRun.id,
          context: `Failed to mark selected OJ recurring instances as billed for billing run ${billingRun.id}.`,
        })
      }

      await updateBillingRunById(supabase, billingRun.id, {
        status: 'sent',
        error_message: null,
        run_finished_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })

      if (claimHeld) {
        try {
          await persistIdempotencyResponse(
            supabase,
            claimKey,
            claimHash,
            {
              state: 'sent',
              invoice_id: invoiceId,
              billing_run_id: billingRun.id,
              sent_to: recipients.to
            },
            24 * 180
          )
          claimHeld = false
        } catch (persistError) {
          console.error('Failed to persist OJ billing invoice send idempotency response:', persistError)
        }
      }

      results.sent++
      results.vendors.push({ vendor_id: vendorId, status: 'sent', invoice_id: invoiceId, invoice_number: invoiceNumber })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error'
      results.failed++
      results.vendors.push({ vendor_id: vendorId, vendor_name: vendorNameForAlert, status: 'failed', error: message })
      try {
        await throwOnMutationError(
          supabase
            .from('oj_billing_runs')
            .update({ status: 'failed', error_message: message, run_finished_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('vendor_id', vendorId)
            .eq('period_yyyymm', period.period_yyyymm),
          `Failed to persist failed billing run state for vendor ${vendorId} period ${period.period_yyyymm}`
        )
      } catch { }
    }
  }

  // The loop has been through every eligible client. The month's pass is
  // finished only if none of them failed: a client whose run failed (no
  // address, a refused email, an invoice that could not be raised) is tried
  // again on the next weekday, up to the 7th, instead of being left until
  // someone forces a run. A send with an unknown outcome is reported as failed
  // once, then skipped on later days, so it does not hold the pass open.
  // A run cut short never reaches this line: the record stays 'running' and
  // the next weekday's run carries on. If the record cannot be written the
  // same thing happens, which is safe: clients already billed are skipped.
  let billingPass: Awaited<ReturnType<typeof finishBillingPass>> | null = null
  if (tracksPass && results.failed === 0) {
    try {
      billingPass = await finishBillingPass(supabase, period.period_yyyymm)
    } catch (passFinishError) {
      console.error('[oj-billing] Failed to mark the billing pass completed:', passFinishError)
    }
  }

  // Send billing alert if any vendors failed
  if (results.failed > 0) {
    try {
      await sendBillingRunAlert(results)
    } catch (alertError) {
      console.error('[oj-billing] Failed to send billing run alert:', alertError)
    }
  }

  const payload = recovery ? { ...results, recovered_runs: recovery } : results
  return NextResponse.json(billingPass ? { ...payload, billing_pass: billingPass } : payload)
}
