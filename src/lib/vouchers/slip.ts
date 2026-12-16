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
}

export interface SlipTypeRow {
  id?: string
  copy: unknown
  slip_text: string | null
  alcohol: boolean
  requires_booking: boolean
}

export interface SlipCustomerRow {
  first_name: string | null
  last_name: string | null
}

// The columns every slip route selects: the voucher, its live type and its customer.
export const SLIP_VOUCHER_SELECT = `id, voucher_number, qr_code, type_id, status, expiry_date, terms_version, customer_id,
       customer:customers!vouchers_customer_id_fkey(first_name, last_name),
       voucher_type:voucher_types!vouchers_type_id_fkey(id, copy, slip_text, alcohol, requires_booking)`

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
  const customerName = customerFullName(customer)
  if (!prize || !slipText || !customerName) return null
  return {
    number: row.voucher_number,
    qrCode: `ANV1-${row.qr_code}`,
    typeId: row.type_id,
    prize,
    slipText,
    alcohol: type.alcohol,
    requiresBooking: type.requires_booking,
    customerName,
    expiryDate: row.expiry_date,
    termsVersion: row.terms_version,
  }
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
