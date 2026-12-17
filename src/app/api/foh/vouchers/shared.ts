// Shared helpers for the FOH voucher API family (spec section 4, F29/F32).
// Not a route file: Next.js only routes files named route.ts.

import { NextResponse } from 'next/server'
import type { createAdminClient } from '@/lib/supabase/admin'
import { getLondonDateIso } from '@/lib/foh/api-auth'
import { completedLondonDaysSince, humaniseAge } from '@/lib/vouchers/age'
import {
  offerFromRow,
  rulesFromRow,
  type VoucherOffer,
  type VoucherTillRules,
  type VoucherTypeOfferRow,
  type VoucherTypeRulesRow,
} from '@/lib/vouchers/till-rules'
import { mapVoucherRow } from '@/types/vouchers'
import type { VoucherErrorCode, VoucherRow, VoucherStatus } from '@/types/vouchers'
import { UNDO_WINDOW_SECONDS } from '@/lib/vouchers/constants'
import { normaliseVoucherNumberInput, isFullVoucherNumber } from '@/lib/vouchers/numbering'
import { displayName } from '@/lib/employees/display-name'
import { isCurrentStaff } from '@/lib/employees/current-staff'

type AdminClient = ReturnType<typeof createAdminClient>

// jsonb payload returned by every voucher lifecycle RPC (migration 20260802000002):
// {success: true, voucher} or {success: false, error_code, current_status, message?}
export interface VoucherRpcResult {
  success: boolean
  voucher?: VoucherRow
  error_code?: VoucherErrorCode
  current_status?: VoucherStatus | null
  message?: string
}

const ERROR_MESSAGES: Partial<Record<VoucherErrorCode, string>> = {
  ALREADY_REDEEMED: 'This voucher has already been used',
  EXPIRED: 'This voucher has expired - only a manager can override an expired voucher',
  NOT_ISSUED: 'This voucher has not been handed out yet',
  CANCELLED: 'This voucher has been cancelled',
  REPLACED: 'This voucher has been replaced',
  NOT_FOUND: 'No voucher found with that number',
  UNDO_WINDOW_CLOSED: `More than ${UNDO_WINDOW_SECONDS} seconds ago - ask a manager`,
  ALREADY_ISSUED: 'This voucher has already been handed out',
  NOT_REDEEMED: 'This voucher has not been marked as used',
  TRANSACTION_MISMATCH: 'This voucher was used on a different order, so the till cannot put it back',
  BATCH_NOT_READY: 'This batch is not ready to hand out yet - ask a manager',
  VALIDATION_ERROR: 'Invalid request',
  FORBIDDEN: 'You do not have permission to do that',
  // Vouchers printed on the receipt printer: the wording the till shows (spec L26-A19 section 9).
  DAILY_LIMIT: 'That manager has approved 20 vouchers today, the most allowed. Ask another manager.',
  NOT_MANAGER: 'Only a manager can approve this.',
  NEEDS_CUSTOMER: 'Find the customer first.',
  TYPE_NOT_PRINTABLE: 'This voucher type cannot be printed on the till yet.',
  // Balance vouchers (Peter, 17 December 2026).
  NOT_MONEY: 'Only a money voucher can carry a balance.',
  NO_BALANCE: 'Nothing is left on this voucher.',
  BALANCE_MISMATCH: 'The amount left does not match yet. The till will ask again.',
  BALANCE_ISSUED: 'A new voucher has already been made for what was left on this one, so it cannot be put back.',
}

function httpStatusForErrorCode(code: VoucherErrorCode | undefined): number {
  switch (code) {
    case 'VALIDATION_ERROR':
      return 400
    case 'FORBIDDEN':
    case 'NOT_MANAGER':
      return 403
    case 'NOT_FOUND':
      return 404
    default:
      return 409
  }
}

// Turns the RPC jsonb result into the FOH mutation response contract:
// success: {success: true, voucher} (200)
// failure: {success: false, errorCode, currentStatus, message} (mapped status)
export function rpcResultResponse(raw: unknown): NextResponse {
  const result = (raw ?? {}) as VoucherRpcResult

  if (result.success && result.voucher) {
    return NextResponse.json({ success: true, voucher: mapVoucherRow(result.voucher) })
  }

  if (result.success) {
    return NextResponse.json({ success: true })
  }

  const errorCode: VoucherErrorCode = result.error_code ?? 'VALIDATION_ERROR'
  const message =
    (errorCode === 'VALIDATION_ERROR' && result.message) ||
    ERROR_MESSAGES[errorCode] ||
    'This action is not allowed for this voucher'

  return NextResponse.json(
    {
      success: false,
      errorCode,
      currentStatus: result.current_status ?? null,
      message
    },
    { status: httpStatusForErrorCode(errorCode) }
  )
}

// The same failure answer as rpcResultResponse, for the slip routes. `detail` is the RPC's own message,
// used only where the fixed wording would mislead (a missing customer is not "No voucher found", and a
// validation message says which field).
export function failureMessage(errorCode: VoucherErrorCode, detail?: string | null): string {
  return (
    ((errorCode === 'VALIDATION_ERROR' || errorCode === 'NOT_FOUND') && detail) ||
    ERROR_MESSAGES[errorCode] ||
    'This action is not allowed for this voucher'
  )
}

export function failureResponse(
  errorCode: VoucherErrorCode,
  currentStatus: VoucherStatus | null,
  detail?: string | null
): NextResponse {
  const message = failureMessage(errorCode, detail)
  return NextResponse.json(
    { success: false, errorCode, currentStatus, message },
    { status: httpStatusForErrorCode(errorCode) }
  )
}

export function validationError(message: string): NextResponse {
  return NextResponse.json(
    { success: false, errorCode: 'VALIDATION_ERROR', currentStatus: null, message },
    { status: 400 }
  )
}

export function serverError(message: string): NextResponse {
  return NextResponse.json({ success: false, message }, { status: 500 })
}

// F29: the employee is referenced by UUID only; the display name is always derived
// server-side from an active employee row, never trusted from the client.
export async function getActiveEmployee(
  supabase: AdminClient,
  employeeId: string
): Promise<{ id: string; name: string } | null> {
  const { data, error } = await supabase
    .from('employees')
    .select('employee_id, first_name, last_name, preferred_name, status, employment_end_date')
    .eq('employee_id', employeeId)
    .in('status', ['Active', 'Started Separation'])
    .maybeSingle()

  // Someone on notice past their last working day has left, the same as a former employee.
  if (error || !data || !isCurrentStaff(data)) {
    return null
  }

  // Stamped on the voucher as who handed it out or took it, and only ever read
  // by staff, so it shows the name the team uses. The empty fallback keeps the
  // old behaviour of treating a nameless row as no employee at all.
  const name = displayName(data, '')

  return name ? { id: data.employee_id as string, name } : null
}

// Normalises client input to the canonical AN-YYMM-NNNN form; returns null when the
// input is not a complete voucher number (mutations always need the full number).
export function requireFullVoucherNumber(raw: string): string | null {
  const normalised = normaliseVoucherNumberInput(raw)
  return isFullVoucherNumber(normalised) ? normalised : null
}

export function buildCustomerName(
  firstName: string | null | undefined,
  lastName: string | null | undefined
): string {
  const parts = [firstName ?? '', lastName ?? ''].map((part) => part.trim()).filter(Boolean)
  return parts.length > 0 ? parts.join(' ') : 'Unknown customer'
}

// ---------------------------------------------------------------------------
// The lookup item: one voucher as the FOH iPad and the till read it. Shared by
// the number lookup (/api/foh/vouchers/lookup) and the till's exact lookup by
// QR code (/api/till/foh/vouchers/by-qr) so the two shapes cannot drift.
// ---------------------------------------------------------------------------

// Amber "expires in N days" threshold, in London days (spec section 4).
const EXPIRING_SOON_DAYS = 7

const MS_PER_DAY = 86_400_000

function isoDateToUtcMs(isoDate: string): number {
  const [year, month, day] = isoDate.split('-').map(Number)
  return Date.UTC(year, month - 1, day)
}

function daysBetweenIsoDates(fromIso: string, toIso: string): number {
  return Math.round((isoDateToUtcMs(toIso) - isoDateToUtcMs(fromIso)) / MS_PER_DAY)
}

// Snapshot entries in voucher_batches.type_definitions are to_jsonb(voucher_types row),
// so they carry the same snake_case shape as the live table (F04).
type TypeInfo = {
  display_title?: string
  entitlement_html?: string
  alcohol?: boolean
  requires_booking?: boolean
  value_pence?: number | null
  // Added with the return-visit vouchers (migration 20261102210508); older snapshots lack them.
  discount_kind?: string
  percent_off?: number | null
}

export type LookupRow = {
  id: string
  voucher_number: string
  type_id: string
  status: VoucherStatus
  value_pence: number | null
  issued_at: string | null
  issued_by_name: string | null
  won_at_label: string | null
  expiry_date: string | null
  redeemed_at: string | null
  redeemed_by_name: string | null
  cancelled_at: string | null
  cancelled_reason: string | null
  replaced_by_id: string | null
  customer: { id: string; first_name: string | null; last_name: string | null } | null
  batch: { pdf_status: string; digital: boolean; type_definitions: Record<string, TypeInfo> | null } | null
  voucher_type: (TypeInfo & VoucherTypeRulesRow & VoucherTypeOfferRow) | null
}

// The columns both lookups select. The rules come from the live voucher type, not the batch
// snapshot, so a rule or offer changed in AMS applies to vouchers that were printed earlier.
export const LOOKUP_SELECT = `id, voucher_number, type_id, status, value_pence,
       issued_at, issued_by_name, won_at_label, expiry_date,
       redeemed_at, redeemed_by_name, cancelled_at, cancelled_reason, replaced_by_id,
       customer:customers!vouchers_customer_id_fkey(id, first_name, last_name),
       batch:voucher_batches!vouchers_batch_id_fkey(pdf_status, digital, type_definitions),
       voucher_type:voucher_types!vouchers_type_id_fkey(display_title, entitlement_html, alcohol, requires_booking, value_pence, discount_kind, percent_off, till_product_ids, till_category_codes, till_weekdays, till_time_from, till_time_to, till_rules_text, till_offer_kind, till_offer_percent, till_offer_max_items, till_extra_with_category_codes, till_extra_product_ids)`

export interface LookupItem {
  number: string
  typeId: string
  typeTitle: string
  entitlementHtml: string
  status: VoucherStatus
  storedStatus: VoucherStatus
  ageDays: number | null
  ageLabel: string | null
  issuedAt: string | null
  issuedByName: string | null
  wonAtLabel: string | null
  expiryDate: string | null
  expiresInDays: number | null
  expiringSoon: boolean
  customer: { id: string; name: string } | null
  alcohol: boolean
  requiresBooking: boolean
  valuePence: number | null
  redeemedAt: string | null
  redeemedByName: string | null
  cancelledAt: string | null
  cancelledReason: string | null
  replacementNumber: string | null
  batchReady: boolean
  percentOff: number | null
  digital: boolean
  /** The till's rules for this voucher type, or null when it has none. */
  rules: VoucherTillRules | null
  /** What it takes off, from the live voucher type (never the batch snapshot). Null: its value, as printed. */
  offer: VoucherOffer | null
}

export function toLookupItem(
  row: LookupRow,
  replacementNumbers: Map<string, string>,
  londonToday: string
): LookupItem {
  const snapshot = row.batch?.type_definitions?.[row.type_id]
  const typeInfo: TypeInfo = snapshot ?? row.voucher_type ?? {}

  // Lookup treats a past expiry as expired regardless of the nightly cron (spec 2.5/4).
  const pastExpiry =
    row.expiry_date !== null && daysBetweenIsoDates(row.expiry_date, londonToday) > 0
  const status: VoucherStatus =
    row.status === 'issued' && pastExpiry ? 'expired' : row.status

  const ageDays = row.issued_at ? completedLondonDaysSince(row.issued_at) : null
  const expiresInDays =
    row.expiry_date !== null ? daysBetweenIsoDates(londonToday, row.expiry_date) : null
  const expiringSoon =
    status === 'issued' &&
    expiresInDays !== null &&
    expiresInDays >= 0 &&
    expiresInDays <= EXPIRING_SOON_DAYS

  return {
    number: row.voucher_number,
    typeId: row.type_id,
    typeTitle: typeInfo.display_title ?? row.type_id,
    entitlementHtml: typeInfo.entitlement_html ?? '',
    status,
    storedStatus: row.status,
    ageDays,
    ageLabel: ageDays !== null ? humaniseAge(ageDays) : null,
    issuedAt: row.issued_at,
    issuedByName: row.issued_by_name,
    wonAtLabel: row.won_at_label,
    expiryDate: row.expiry_date,
    expiresInDays,
    expiringSoon,
    customer: row.customer
      ? { id: row.customer.id, name: buildCustomerName(row.customer.first_name, row.customer.last_name) }
      : null,
    alcohol: typeInfo.alcohol ?? false,
    requiresBooking: typeInfo.requires_booking ?? false,
    valuePence: row.value_pence ?? typeInfo.value_pence ?? null,
    redeemedAt: row.redeemed_at,
    redeemedByName: row.redeemed_by_name,
    cancelledAt: row.cancelled_at,
    cancelledReason: row.cancelled_reason,
    replacementNumber: row.replaced_by_id
      ? replacementNumbers.get(row.replaced_by_id) ?? null
      : null,
    batchReady: row.batch?.pdf_status === 'ready',
    percentOff: typeInfo.discount_kind === 'percent' ? typeInfo.percent_off ?? null : null,
    digital: row.batch?.digital ?? false,
    rules: rulesFromRow(row.voucher_type),
    offer: offerFromRow(row.voucher_type),
  }
}

// Builds the items for a set of rows. Replacement numbers come from a second query:
// vouchers carries two self-FKs, and a self-referencing embed is direction-ambiguous in
// PostgREST, so resolve by id. Returns null when that query fails.
export async function toLookupItems(supabase: AdminClient, rows: LookupRow[]): Promise<LookupItem[] | null> {
  const replacementIds = rows
    .map((row) => row.replaced_by_id)
    .filter((value): value is string => Boolean(value))
  const replacementNumbers = new Map<string, string>()

  if (replacementIds.length > 0) {
    const { data: replacements, error: replacementsError } = await supabase
      .from('vouchers')
      .select('id, voucher_number')
      .in('id', replacementIds)

    if (replacementsError) {
      return null
    }

    for (const replacement of (replacements ?? []) as Array<{ id: string; voucher_number: string }>) {
      replacementNumbers.set(replacement.id, replacement.voucher_number)
    }
  }

  const londonToday = getLondonDateIso()
  return rows.map((row) => toLookupItem(row, replacementNumbers, londonToday))
}
