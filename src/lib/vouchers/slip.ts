// Vouchers printed on the receipt printer (A19, spec L26-A19 sections 4, 9 and 10): the one shape the
// till prints from, and the approver check the till routes share. Server only.

import type { createAdminClient } from '@/lib/supabase/admin'
import { getActiveEmployee } from '@/app/api/foh/vouchers/shared'
import { decodeHtmlEntities } from '@/lib/vouchers/html-text'

type AdminClient = ReturnType<typeof createAdminClient>

/** The one shape that carries the QR text. Every field is plain text; nothing is ever blank. */
export interface SlipVoucher {
  number: string
  qrCode: string
  typeId: string
  prize: string
  slipText: string
  alcohol: boolean
  requiresBooking: boolean
  customerName: string
  expiryDate: string
  termsVersion: string
  /**
   * A money voucher (a fixed amount, no offer): it can be part-used, and what is left goes on a new voucher
   * (Peter, 17 December 2026). Sent only when true, so an older till that does not know it never sees it.
   */
  partUse?: true
  /** A balance voucher only: the number of the money voucher whose unused value it carries. */
  balanceOf?: string
}

/** A voucher as the slip routes read it (snake_case, as stored). */
export interface SlipVoucherRow {
  voucher_number: string
  qr_code: string
  type_id: string
  status?: string
  expiry_date: string | null
  terms_version: string
  customer_id?: string | null
  /** The voucher's own value; a balance voucher holds less than its type. */
  value_pence?: number | null
  /** A balance voucher only: the id of the voucher it is the balance of. */
  balance_of_id?: string | null
  /** A balance voucher only: the voucher it is the balance of, filled in by withBalanceOf. */
  balance_of?: { voucher_number: string } | null
}

export interface SlipTypeRow {
  id?: string
  copy: unknown
  slip_text: string | null
  alcohol: boolean
  requires_booking: boolean
  discount_kind?: string | null
  till_offer_kind?: string | null
  value_pence?: number | null
}

export interface SlipCustomerRow {
  first_name: string | null
  last_name: string | null
}

// The columns every slip route selects: the voucher, its live type and its customer.
export const SLIP_VOUCHER_SELECT = `id, voucher_number, qr_code, type_id, status, expiry_date, terms_version, customer_id, value_pence, balance_of_id,
       customer:customers!vouchers_customer_id_fkey(first_name, last_name),
       voucher_type:voucher_types!vouchers_type_id_fkey(id, copy, slip_text, alcohol, requires_booking, discount_kind, till_offer_kind, value_pence)`

export interface SlipSourceRow extends SlipVoucherRow {
  id: string
  status: string
  customer: SlipCustomerRow | null
  voucher_type: SlipTypeRow | null
}

/** The prize words on the type's copy, as plain text, or null when there are none. */
export function prizeFromCopy(copy: unknown): string | null {
  if (!copy || typeof copy !== 'object') return null
  const prize = (copy as Record<string, unknown>).prize
  if (typeof prize !== 'string') return null
  const text = decodeHtmlEntities(prize).trim()
  return text || null
}

export function customerFullName(customer: SlipCustomerRow | null | undefined): string | null {
  if (!customer) return null
  const name = [customer.first_name, customer.last_name]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join(' ')
  return name || null
}

/** Pence as the slip prints them: whole pounds as "£10", else "£14.20". */
export function slipPounds(pence: number): string {
  const pounds = Math.floor(pence / 100)
  const rest = pence % 100
  return rest === 0 ? `£${pounds}` : `£${pounds}.${String(rest).padStart(2, '0')}`
}

/** Whether a voucher of this type, at this value, is a money voucher that can be part-used. */
export function isPartUse(type: SlipTypeRow, valuePence: number | null | undefined): boolean {
  return (type.discount_kind ?? 'fixed') === 'fixed' && !type.till_offer_kind && (valuePence ?? type.value_pence ?? 0) > 0
}

/**
 * A balance voucher's words: the type's short line with its amount replaced by what is left (each money
 * type's line starts with its amount, "£10 towards food ..."), and the number it came from when it fits.
 */
function balanceWords(slipText: string, balancePence: number, ofNumber: string): { prize: string; slipText: string } {
  const amount = slipPounds(balancePence)
  const replaced = /£\d+(?:\.\d{2})?/.test(slipText) ? slipText.replace(/£\d+(?:\.\d{2})?/, amount) : `${amount} left. ${slipText}`
  const withFrom = `${replaced.replace(/[.\s]+$/, "")}, left from ${ofNumber}.`
  return { prize: `${amount} left to spend`, slipText: withFrom.length <= 140 ? withFrom : replaced.slice(0, 140) }
}

/**
 * Builds the SlipVoucher, or null when anything the paper needs is missing (no customer, no short line,
 * no prize words, no use by date). The till throws on a blank value, so a null here is never sent as blank.
 */
export function buildSlipVoucher(
  row: SlipVoucherRow,
  type: SlipTypeRow | null,
  customer: SlipCustomerRow | null
): SlipVoucher | null {
  if (!type || !row.expiry_date || !row.qr_code) return null
  const prize = prizeFromCopy(type.copy)
  const slipText = type.slip_text ? decodeHtmlEntities(type.slip_text).trim() : ''
  // A balance voucher of an old card with no customer still prints: it is the guest's change.
  const balanceOf = row.balance_of?.voucher_number ?? null
  const customerName = customerFullName(customer) ?? (balanceOf ? 'Our guest' : null)
  if (!prize || !slipText || !customerName) return null
  const partUse = isPartUse(type, row.value_pence)
  const words = balanceOf && row.value_pence ? balanceWords(slipText, row.value_pence, balanceOf) : { prize, slipText }
  return {
    number: row.voucher_number,
    qrCode: `ANV1-${row.qr_code}`,
    typeId: row.type_id,
    prize: words.prize,
    slipText: words.slipText,
    alcohol: type.alcohol,
    requiresBooking: type.requires_booking,
    customerName,
    expiryDate: row.expiry_date,
    termsVersion: row.terms_version,
    ...(partUse ? { partUse: true as const } : {}),
    ...(balanceOf ? { balanceOf } : {}),
  }
}

/**
 * Fills in balance_of (the old voucher's number) on balance vouchers, read by id in one query. A self-embed
 * in SLIP_VOUCHER_SELECT is not used: PostgREST does not reliably resolve a self-referencing hint. Null when
 * the read fails, so a balance slip is never built without its "left" words.
 */
export async function withBalanceOf<T extends SlipVoucherRow>(
  supabase: Pick<AdminClient, 'from'>,
  rows: T[]
): Promise<T[] | null> {
  const ids = Array.from(new Set(rows.map((row) => row.balance_of_id).filter((id): id is string => Boolean(id))))
  if (ids.length === 0) return rows
  const { data, error } = await supabase.from('vouchers').select('id, voucher_number').in('id', ids)
  if (error || !data) return null
  const numbers = new Map((data as Array<{ id: string; voucher_number: string }>).map((row) => [row.id, row.voucher_number]))
  const filled: T[] = []
  for (const row of rows) {
    if (!row.balance_of_id) {
      filled.push(row)
      continue
    }
    const number = numbers.get(row.balance_of_id)
    if (!number) return null
    filled.push({ ...row, balance_of: { voucher_number: number } })
  }
  return filled
}

export function buildSlipVoucherFromSource(row: SlipSourceRow): SlipVoucher | null {
  return buildSlipVoucher(row, row.voucher_type, row.customer)
}

export type SlipApprover =
  | { ok: true; id: string; name: string }
  | { ok: false; reason: 'not_manager' | 'error' }

/**
 * Whether an employee may approve a voucher at the till: a current employee (Active, or on notice up to
 * their last working day) with an enabled till role of manager. The database function
 * `voucher_create_issued` applies the same rule again when it makes a voucher; this check is for the
 * reprint route, which makes no voucher. A database failure answers 'error', never a pass.
 */
export async function checkTillManager(supabase: AdminClient, employeeId: string): Promise<SlipApprover> {
  const employee = await getActiveEmployee(supabase, employeeId)
  if (!employee) return { ok: false, reason: 'not_manager' }

  const { data, error } = await supabase
    .from('till_staff_access')
    .select('employee_id, till_role, is_enabled')
    .eq('employee_id', employee.id)
    .maybeSingle()
  if (error) return { ok: false, reason: 'error' }
  if (!data || data.till_role !== 'manager' || data.is_enabled !== true) return { ok: false, reason: 'not_manager' }
  return { ok: true, id: employee.id, name: employee.name }
}
