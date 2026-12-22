'use server'

// Vouchers made on demand and printed on the till's receipt printer (A19, spec L26-A19 sections 6 and 7).
// Staff screens' side: make a voucher, ask the till to print one, read how that request went, and set
// the words a type prints on its slip. The database function voucher_create_issued does the making.

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getTodayIsoDate, shiftIsoDate } from '@/lib/dateUtils'
import { EVENT_DAY_CUTOVER_HOUR } from '@/lib/vouchers/constants'
import { isFullVoucherNumber, normaliseVoucherNumberInput } from '@/lib/vouchers/numbering'
import { SLIP_VOUCHER_SELECT, buildSlipVoucherFromSource, withBalanceOf, type SlipSourceRow } from '@/lib/vouchers/slip'
import {
  NO_ANSWER_REASON,
  PRINT_REQUEST_STALE_MS,
  derivePrintState,
  isPrintRequestActive,
  type PrintRequestRow,
  type VoucherPrintState,
} from '@/lib/vouchers/slip-print-state'
import { parseSlipText } from '@/lib/vouchers/slip-text'
import { failureMessage } from '@/app/api/foh/vouchers/shared'
import type { VoucherErrorCode, VoucherStatus } from '@/types/vouchers'

const LONDON_TZ = 'Europe/London'

// ---------------------------------------------------------------------------
// Result and view types
// ---------------------------------------------------------------------------

export interface CreateSlipVoucherData {
  voucherNumber: string
  /** True when a print request was queued for the till. */
  printRequested: boolean
  /** Set when the voucher exists but the print request could not be saved: open the voucher and press Print at the bar. */
  printWarning?: string
}

export interface SlipTypeOption {
  id: string
  displayTitle: string
  valuePence: number | null
  /** False when the type has no words for the slip; reason says why. */
  printable: boolean
  reason: string | null
}

export interface SlipEventOption {
  id: string
  name: string
  date: string
  time: string | null
}

export interface SlipCreateContext {
  types: SlipTypeOption[]
  events: SlipEventOption[]
  todayIso: string
}

// ---------------------------------------------------------------------------
// Permission helpers
// ---------------------------------------------------------------------------

interface SlipActor {
  userId: string
  actorName: string
}

async function requireSlipActor(actions: Array<'create' | 'manage'>): Promise<SlipActor | null> {
  const { user } = await getCurrentUser()
  if (!user) return null
  let allowed = false
  for (const action of actions) {
    if (await checkUserPermission('vouchers', action, user.id)) {
      allowed = true
      break
    }
  }
  if (!allowed) return null
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>
  const fullName =
    typeof meta.full_name === 'string' && meta.full_name.trim().length > 0 ? meta.full_name.trim() : null
  return { userId: user.id, actorName: fullName ?? user.email ?? 'Manager' }
}

/** The employee record behind a signed-in user, when there is one. A failed lookup is not a refusal. */
async function employeeIdForUser(userId: string): Promise<string | null> {
  const { data, error } = await createAdminClient()
    .from('employees')
    .select('employee_id')
    .eq('auth_user_id', userId)
    .maybeSingle()
  if (error || !data) return null
  return (data as { employee_id: string }).employee_id
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const createSlipSchema = z
  .object({
    createKey: z.string().uuid('Something went wrong with the form. Reload the page and try again.'),
    typeId: z.string().trim().min(1, 'Choose a prize').max(100),
    customerId: z.string().uuid('Find the customer first.'),
    eventId: z.string().uuid().nullable().optional(),
    wonAtLabel: z.string().trim().max(200).nullable().optional(),
    days: z.union([z.literal(30), z.literal(60), z.literal(90)]),
    printAtBar: z.boolean(),
  })
  .refine((value) => Boolean(value.eventId) || Boolean(value.wonAtLabel), {
    message: 'Pick an event or type where the voucher was won',
    path: ['wonAtLabel'],
  })

const numberSchema = z.object({ number: z.string().trim().min(1, 'Enter a voucher number') })

const slipTextSchema = z.object({
  typeId: z.string().trim().min(1).max(100),
  slipText: z.string().nullable(),
})

function fullNumber(raw: string): string | null {
  const normalised = normaliseVoucherNumberInput(raw)
  return isFullVoucherNumber(normalised) ? normalised : null
}

interface CreateRpcResult {
  success: boolean
  replay?: boolean
  error_code?: VoucherErrorCode
  message?: string
  voucher?: { id: string; voucher_number: string }
}

// ---------------------------------------------------------------------------
// Make a voucher
// ---------------------------------------------------------------------------

/**
 * Makes one issued voucher for a customer and, when asked, queues a print at the bar. The signed-in user
 * is the approver, so the voucher counts towards their 20 a day. The caller sends one create key per form and
 * sends it again on every retry: the database function answers a repeated key with the voucher it already
 * made (a replay), so a retry never makes a second voucher. A replay queues no second print request and
 * writes no second audit row.
 *
 * If the voucher is made but the print request cannot be saved, this still succeeds and says so in
 * `printWarning`, because an error would invite a second, duplicate voucher.
 */
export async function createSlipVoucher(input: {
  createKey: string
  typeId: string
  customerId: string
  eventId?: string | null
  wonAtLabel?: string | null
  days: 30 | 60 | 90
  printAtBar: boolean
}): Promise<{ success?: boolean; error?: string; data?: CreateSlipVoucherData }> {
  const refusal = readOnlyRefusal('vouchers')
  if (refusal) return { error: refusal }
  const ctx = await requireSlipActor(['create'])
  if (!ctx) return { error: 'You do not have permission to create vouchers.' }

  const parsed = createSlipSchema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }
  const { createKey, typeId, customerId, eventId, wonAtLabel, days, printAtBar } = parsed.data

  // One reading of today, so the "today" the database checks against and the use by date cannot disagree.
  const today = getTodayIsoDate()
  const expiryDate = shiftIsoDate(today, days)
  if (!expiryDate) return { error: 'Could not work out the use by date.' }

  const actorEmployeeId = await employeeIdForUser(ctx.userId)
  const admin = createAdminClient()
  const { data, error } = await admin.rpc('voucher_create_issued', {
    p_type_id: typeId,
    p_customer_id: customerId,
    p_event_id: eventId ?? null,
    p_won_at_label: wonAtLabel?.trim() ? wonAtLabel.trim() : null,
    p_expiry_date: expiryDate,
    p_london_today: today,
    p_source: 'management',
    p_actor_employee_id: actorEmployeeId,
    p_actor_user_id: ctx.userId,
    p_actor_name: ctx.actorName,
    p_approver_employee_id: null,
    p_approver_user_id: ctx.userId,
    p_approver_name: ctx.actorName,
    p_create_key: createKey,
  })
  if (error) {
    console.error('voucher_create_issued failed', error)
    return { error: 'Something went wrong talking to the database. Please try again.' }
  }

  const result = (data ?? {}) as CreateRpcResult
  if (!result.success || !result.voucher) {
    const code: VoucherErrorCode = result.error_code ?? 'VALIDATION_ERROR'
    return { error: failureMessage(code, result.message) }
  }

  const voucher = result.voucher
  if (result.replay) {
    // The same key again: the voucher already exists and was dealt with the first time. Say what happened then.
    const { data: existing, error: existingError } = await admin
      .from('voucher_print_requests')
      .select('id')
      .eq('voucher_id', voucher.id)
      .limit(1)
    if (existingError) console.error('voucher_print_requests lookup failed on a replay', existingError)
    revalidatePath('/vouchers')
    revalidatePath('/vouchers/all')
    revalidatePath(`/vouchers/${voucher.voucher_number}`)
    return {
      success: true,
      data: {
        voucherNumber: voucher.voucher_number,
        printRequested: !existingError && ((existing ?? []) as unknown[]).length > 0,
      },
    }
  }

  await logAuditEvent({
    user_id: ctx.userId,
    operation_type: 'create_slip',
    resource_type: 'voucher',
    resource_id: voucher.id,
    operation_status: 'success',
    additional_info: {
      voucher_number: voucher.voucher_number,
      type_id: typeId,
      customer_id: customerId,
      expiry_date: expiryDate,
      print_at_bar: printAtBar,
    },
  })

  let printRequested = false
  let printWarning: string | undefined
  if (printAtBar) {
    const { error: requestError } = await admin.from('voucher_print_requests').insert({
      voucher_id: voucher.id,
      kind: 'first',
      asked_by_user_id: ctx.userId,
      asked_by_name: ctx.actorName,
    })
    if (requestError) {
      console.error('voucher_print_requests insert failed after the voucher was made', requestError)
      printWarning =
        'The voucher was made, but the request to print it could not be saved. Open it and press Print at the bar.'
    } else {
      printRequested = true
    }
  }

  revalidatePath('/vouchers')
  revalidatePath('/vouchers/all')
  revalidatePath(`/vouchers/${voucher.voucher_number}`)
  return {
    success: true,
    data: { voucherNumber: voucher.voucher_number, printRequested, ...(printWarning ? { printWarning } : {}) },
  }
}

// ---------------------------------------------------------------------------
// Print at the bar
// ---------------------------------------------------------------------------

const ALREADY_WAITING = 'A print request for this voucher is already waiting for the till.'

const NOT_PRINTABLE_STATUS_WORDS: Partial<Record<VoucherStatus, string>> = {
  generated: 'This voucher has not been handed out yet, so there is nothing to print.',
  redeemed: 'This voucher has already been used.',
  expired: 'This voucher has expired.',
  cancelled: 'This voucher has been cancelled.',
  replaced: 'This voucher has been replaced.',
}

const STALE_REASON = NO_ANSWER_REASON

/**
 * Closes this voucher's requests that are still waiting or taken but have gone unanswered for over
 * PRINT_REQUEST_STALE_MS, the same rule derivePrintState applies on screen. The unique index allows one
 * active request per voucher, so a stuck row must be closed before a new one can be queued.
 */
async function closeStalePrintRequests(voucherId: string): Promise<boolean> {
  const admin = createAdminClient()
  const now = Date.now()
  const cutoff = new Date(now - PRINT_REQUEST_STALE_MS).toISOString()
  const finished = new Date(now).toISOString()
  const closed = { state: 'not_printed', finished_at: finished, reason: STALE_REASON }
  const waiting = await admin
    .from('voucher_print_requests')
    .update(closed)
    .eq('voucher_id', voucherId)
    .eq('state', 'waiting')
    .lt('asked_at', cutoff)
  if (waiting.error) return false
  const taken = await admin
    .from('voucher_print_requests')
    .update(closed)
    .eq('voucher_id', voucherId)
    .eq('state', 'taken')
    .lt('taken_at', cutoff)
  return !taken.error
}

async function latestPrintRequest(voucherId: string): Promise<{ row: PrintRequestRow | null } | { error: string }> {
  const { data, error } = await createAdminClient()
    .from('voucher_print_requests')
    .select('id, kind, state, asked_at, taken_at, finished_at, reason')
    .eq('voucher_id', voucherId)
    .order('asked_at', { ascending: false })
    .limit(1)
  if (error) return { error: 'Could not check earlier print requests.' }
  const rows = (data ?? []) as PrintRequestRow[]
  return { row: rows[0] ?? null }
}

/**
 * Asks the till to print a voucher again at the bar. The voucher must be issued, in date (London), linked to
 * a customer and its type must have words for the slip. Refused while an earlier request is still waiting
 * or being printed; one left over 15 minutes is closed first. The request is a `first` print when the voucher was
 * made here and has never printed, otherwise a `reprint`, and only a reprint logs a `reprinted` event.
 */
export async function requestVoucherPrint(input: {
  number: string
}): Promise<{ success?: boolean; error?: string; data?: { requestId: string } }> {
  const refusal = readOnlyRefusal('vouchers')
  if (refusal) return { error: refusal }
  const ctx = await requireSlipActor(['create', 'manage'])
  if (!ctx) return { error: 'You do not have permission to print vouchers.' }

  const parsed = numberSchema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Enter a voucher number' }
  const number = fullNumber(parsed.data.number)
  if (!number) return { error: 'Enter the full voucher number, for example AN-2607-0148.' }

  const admin = createAdminClient()
  const { data, error } = await admin
    .from('vouchers')
    .select(SLIP_VOUCHER_SELECT)
    .eq('voucher_number', number)
    .maybeSingle()
  if (error) return { error: 'Could not load the voucher.' }
  if (!data) return { error: 'No voucher with that number was found.' }
  const [row] = (await withBalanceOf(admin, [data as unknown as SlipSourceRow])) ?? []
  if (!row) return { error: 'Could not load the voucher.' }

  const statusWords = NOT_PRINTABLE_STATUS_WORDS[row.status as VoucherStatus]
  if (statusWords) return { error: statusWords }
  if (row.status !== 'issued') return { error: 'This voucher cannot be printed.' }
  if (row.expiry_date !== null && row.expiry_date < getTodayIsoDate()) return { error: 'This voucher has expired.' }
  if (!row.customer_id || !row.customer) return { error: failureMessage('NEEDS_CUSTOMER') }
  if (!buildSlipVoucherFromSource(row)) return { error: failureMessage('TYPE_NOT_PRINTABLE') }

  if (!(await closeStalePrintRequests(row.id))) return { error: 'Could not check earlier print requests.' }

  const latest = await latestPrintRequest(row.id)
  if ('error' in latest) return { error: latest.error }
  if (latest.row && isPrintRequestActive(derivePrintState(latest.row, new Date()))) {
    return { error: ALREADY_WAITING }
  }

  // A first print is the voucher's first successful one, for a voucher made in this app. Anything else is a reprint.
  let kind: 'first' | 'reprint' = 'reprint'
  const { data: made, error: madeError } = await admin
    .from('vouchers')
    .select('approved_by_user_id')
    .eq('id', row.id)
    .maybeSingle()
  if (madeError) return { error: 'Could not check earlier print requests.' }
  if ((made as { approved_by_user_id: string | null } | null)?.approved_by_user_id) {
    const { data: printedRows, error: printedError } = await admin
      .from('voucher_print_requests')
      .select('id')
      .eq('voucher_id', row.id)
      .eq('state', 'printed')
      .limit(1)
    if (printedError) return { error: 'Could not check earlier print requests.' }
    if (((printedRows ?? []) as unknown[]).length === 0) kind = 'first'
  }

  const { data: inserted, error: insertError } = await admin
    .from('voucher_print_requests')
    .insert({
      voucher_id: row.id,
      kind,
      asked_by_user_id: ctx.userId,
      asked_by_name: ctx.actorName,
    })
    .select('id')
    .maybeSingle()
  if (insertError?.code === '23505') {
    // Another request got in between the check and the insert; the unique index let only one through.
    return { error: ALREADY_WAITING }
  }
  if (insertError || !inserted) {
    console.error('voucher_print_requests insert failed', insertError)
    return { error: 'Could not send the request to the till. Please try again.' }
  }
  const requestId = (inserted as { id: string }).id

  // Only a reprint is a "reprinted" event: a first print is not a repeat of anything.
  let eventError: unknown = null
  if (kind === 'reprint') {
    const { error } = await admin.from('voucher_events').insert({
      voucher_id: row.id,
      action: 'reprinted',
      actor_user_id: ctx.userId,
      actor_employee_id: null,
      actor_name: ctx.actorName,
      source: 'management',
      detail: { request_id: requestId, channel: 'bar printer request' },
    })
    eventError = error
    if (error) {
      // The request is already queued and will print; the audit entry below still records who asked.
      console.error('voucher_events insert failed for a print request', error)
    }
  }

  await logAuditEvent({
    user_id: ctx.userId,
    operation_type: 'request_print',
    resource_type: 'voucher',
    resource_id: row.id,
    operation_status: 'success',
    additional_info: { voucher_number: number, request_id: requestId, kind, event_logged: kind === 'reprint' && !eventError },
  })
  revalidatePath(`/vouchers/${number}`)
  return { success: true, data: { requestId } }
}

/** The latest print request for a voucher, as a state: null when none has ever been made. */
export async function getVoucherPrintState(
  rawNumber: string
): Promise<{ success?: boolean; error?: string; data?: VoucherPrintState | null }> {
  const ctx = await requireSlipActor(['create', 'manage'])
  if (!ctx) return { error: 'You do not have permission to view print requests.' }

  const number = fullNumber(typeof rawNumber === 'string' ? rawNumber : '')
  if (!number) return { error: 'Enter the full voucher number, for example AN-2607-0148.' }

  const { data, error } = await createAdminClient()
    .from('vouchers')
    .select('id')
    .eq('voucher_number', number)
    .maybeSingle()
  if (error) return { error: 'Could not load the voucher.' }
  if (!data) return { error: 'No voucher with that number was found.' }

  const latest = await latestPrintRequest((data as { id: string }).id)
  if ('error' in latest) return { error: latest.error }
  return { success: true, data: latest.row ? derivePrintState(latest.row, new Date()) : null }
}

// ---------------------------------------------------------------------------
// The words on the slip
// ---------------------------------------------------------------------------

/** Sets the words a type prints on its slip (1 to 140 characters), or clears them when empty. Needs manage. */
export async function updateVoucherTypeSlipText(input: {
  typeId: string
  slipText: string | null
}): Promise<{ success?: boolean; error?: string; data?: { slipText: string | null } }> {
  const refusal = readOnlyRefusal('vouchers')
  if (refusal) return { error: refusal }
  const ctx = await requireSlipActor(['manage'])
  if (!ctx) return { error: 'You do not have permission to change voucher types.' }

  const parsed = slipTextSchema.safeParse(input)
  if (!parsed.success) return { error: 'Check the words and try again.' }
  const words = parseSlipText(parsed.data.slipText)
  if (!words.ok) return { error: words.error }

  const { data, error } = await createAdminClient()
    .from('voucher_types')
    .update({ slip_text: words.value })
    .eq('id', parsed.data.typeId)
    .select('id')
    .maybeSingle()
  if (error) return { error: 'Could not save the words. Try again.' }
  if (!data) return { error: 'Voucher type not found.' }

  await logAuditEvent({
    user_id: ctx.userId,
    operation_type: 'update_slip_text',
    resource_type: 'voucher',
    resource_id: parsed.data.typeId,
    operation_status: 'success',
    additional_info: { type_id: parsed.data.typeId, slip_text: words.value },
  })
  revalidatePath('/vouchers/types')
  revalidatePath('/vouchers/create')
  return { success: true, data: { slipText: words.value } }
}

// ---------------------------------------------------------------------------
// What the Create screen needs
// ---------------------------------------------------------------------------

function londonHour(now: Date): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: LONDON_TZ, hour: '2-digit', hourCycle: 'h23' }).format(now)
  )
}

/**
 * The prizes and today's events for the Create screen. Types that are inactive or email only are left out;
 * a type with no words for the slip is listed as not available, with the reason. Needs create or manage.
 */
export async function getSlipCreateContext(): Promise<{ success?: boolean; error?: string; data?: SlipCreateContext }> {
  const ctx = await requireSlipActor(['create', 'manage'])
  if (!ctx) return { error: 'You do not have permission to create vouchers.' }

  const admin = createAdminClient()
  const todayIso = getTodayIsoDate()
  const previous = shiftIsoDate(todayIso, -1)
  // Before the event-day cutover (6am) last night's events are still "today's".
  const dates = londonHour(new Date()) < EVENT_DAY_CUTOVER_HOUR && previous ? [previous, todayIso] : [todayIso]

  const [typesResult, eventsResult] = await Promise.all([
    admin
      .from('voucher_types')
      .select('id, display_title, value_pence, slip_text')
      .eq('active', true)
      .eq('digital_only', false)
      .order('sort_order', { ascending: true }),
    admin
      .from('events')
      .select('id, name, date, time, event_status')
      .in('date', dates)
      .neq('event_status', 'cancelled')
      .order('date', { ascending: true })
      .order('time', { ascending: true }),
  ])
  if (typesResult.error) return { error: 'Could not load the voucher types.' }
  if (eventsResult.error) return { error: "Could not load today's events." }

  const types: SlipTypeOption[] = (
    (typesResult.data ?? []) as {
      id: string
      display_title: string
      value_pence: number | null
      slip_text: string | null
    }[]
  ).map((row) => {
    const printable = Boolean(row.slip_text && row.slip_text.trim())
    return {
      id: row.id,
      displayTitle: row.display_title,
      valuePence: row.value_pence,
      printable,
      reason: printable ? null : 'It has no words for the printed slip yet.',
    }
  })
  const events: SlipEventOption[] = (
    (eventsResult.data ?? []) as { id: string; name: string; date: string; time: string | null }[]
  ).map((row) => ({ id: row.id, name: row.name, date: row.date, time: row.time }))

  return { success: true, data: { types, events, todayIso } }
}
