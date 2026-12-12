import { z } from 'zod'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { SYSTEM_USER_ID } from '@/lib/system-user'

/**
 * The till's cash-up (OJ-EPOS spec part 2 sections 15.6 and 15.7): the body schema, the pence to
 * pounds conversion, the decision about what an existing row allows, the RPC arguments and the
 * answers. No I/O: the route passes in what it has read.
 */

/** The twelve denominations, in pence (part 1 section 6.15). */
export const DENOMINATIONS_PENCE = [5000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5, 2, 1] as const
export const SALES_CATEGORIES = ['drinks_sales', 'food_sales', 'other_sales'] as const
// ONLINE is money customers paid by card on their own phone (till bill payments, A18). The till sends
// it as its own row, never inside CARD, which is only what the card reader took.
export const PAYMENT_TYPE_CODES = ['CASH', 'CARD', 'ONLINE'] as const

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const pence = z.number().int()

/**
 * The request body. Unknown top-level keys are stripped, never refused (no `.strict()`): a 422 is
 * refused for good by the till's outbox, so a field the till adds later (L07's service charge, L16's
 * report figures) must never turn every cash-up into a refusal. Required fields stay required.
 */
export const tillCashupBodySchema = z
  .object({
    status: z.enum(['draft', 'submitted']),
    till_reference: z.string().trim().min(1).max(200),
    close_no: z.number().int().min(1),
    closed_by_employee_id: z.string().regex(UUID_PATTERN, 'not a valid id'),
    notes: z.string().nullable().optional(),
    float_pence: pence,
    // Part of the contract from slice L07 on: a whole number of pence, 0 when absent. Kept apart
    // from sales and from every payment figure.
    service_charge_pence: z.number().int().min(0).default(0),
    payment_breakdowns: z
      .array(
        z.object({
          payment_type_code: z.enum(PAYMENT_TYPE_CODES),
          payment_type_label: z.string().trim().min(1),
          expected_amount_pence: pence,
          counted_amount_pence: pence,
        }),
      )
      .refine(
        (rows) => {
          // Exactly one CASH and one CARD; at most one ONLINE, and nothing else.
          const count = (code: string) => rows.filter((row) => row.payment_type_code === code).length
          return count('CASH') === 1 && count('CARD') === 1 && count('ONLINE') <= 1 && rows.length === 2 + count('ONLINE')
        },
        'needs exactly one CASH and one CARD, and at most one ONLINE',
      ),
    cash_counts: z
      .array(
        z.object({
          denomination_pence: z.number().refine((value) => (DENOMINATIONS_PENCE as readonly number[]).includes(value), 'not one of the twelve denominations'),
          quantity: z.number().int().min(0),
        }),
      )
      .refine(
        (rows) => new Set(rows.map((row) => row.denomination_pence)).size === rows.length,
        'a denomination is sent twice',
      ),
    // A negative figure (a day with more refunds than sales) is accepted: migration
    // 20261207100400 drops the table's amount >= 0 check in the same release (LA18).
    sales_breakdowns: z
      .array(z.object({
          sales_category: z.enum(SALES_CATEGORIES),
          amount_pence: pence,
        }))
      .refine(
        (rows) =>
          rows.length === SALES_CATEGORIES.length &&
          new Set(rows.map((row) => row.sales_category)).size === SALES_CATEGORIES.length,
        'needs each sales category exactly once',
      ),
  })
  .superRefine((body, ctx) => {
    // The count less the float is the cash takings figure (AD-12): the same story twice.
    const cash = body.payment_breakdowns.find((row) => row.payment_type_code === 'CASH')
    if (!cash) return
    const counted = body.cash_counts.reduce((sum, row) => sum + row.denomination_pence * row.quantity, 0)
    if (counted - body.float_pence !== cash.counted_amount_pence) {
      ctx.addIssue({
        code: 'custom',
        path: ['cash_counts'],
        message: 'the count less the float must equal the CASH counted amount',
      })
    }
  })

export type TillCashupBody = z.infer<typeof tillCashupBodySchema>

export interface ValidationDetail {
  field: string
  message: string
}

/** zod's issues as `{ field, message }`: paths and messages, never the values sent. */
export function validationDetails(error: z.ZodError): ValidationDetail[] {
  return error.issues.map((issue) => ({ field: issue.path.join('.') || 'body', message: issue.message }))
}

/** `YYYY-MM-DD` that is a real calendar date. */
export function isRealDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/**
 * The trading date of a write: a real date, and not after today in Europe/London. `today` is
 * injectable for tests; by default it is London's today (src/lib/dateUtils.ts), so the answer is
 * the same under TZ=Europe/London and TZ=UTC.
 */
export function validateSessionDate(value: string, today: string = getTodayIsoDate()): ValidationDetail | null {
  if (!isRealDate(value)) return { field: 'session_date', message: 'not a real date' }
  if (value > today) return { field: 'session_date', message: 'is in the future' }
  return null
}

/**
 * Whole pence as pounds text with two decimals, by integer maths: never a float divided and
 * rounded. 50150 gives "501.50", -5 gives "-0.05".
 */
export function penceToPoundsText(value: number): string {
  const sign = value < 0 ? '-' : ''
  const magnitude = Math.abs(value)
  const pounds = Math.trunc(magnitude / 100)
  const rest = magnitude % 100
  return `${sign}${pounds}.${String(rest).padStart(2, '0')}`
}

export type NotWritableReason = 'voided' | 'manual_session' | 'approved' | 'locked'

/** What the route has read about the one row for the site and date. */
export interface ExistingCashup {
  id: string
  status: string
  source: string | null
  voided_at: string | null
}

export type WriteDecision =
  | { action: 'create' }
  | { action: 'replace'; sessionId: string }
  | { action: 'refuse'; reason: NotWritableReason; status: string; source: string; sessionId: string }

/**
 * What an existing row allows (spec section 15.6, behaviour table). Checked in the table's order:
 * voided first, then a hand entry, then approved, then locked. Only a till-sent row that is not
 * voided and is `draft` or `submitted` may be replaced.
 */
export function writeDecision(existing: ExistingCashup | null): WriteDecision {
  if (!existing) return { action: 'create' }
  const source = existing.source ?? 'manual'
  const refuse = (reason: NotWritableReason): WriteDecision => ({
    action: 'refuse',
    reason,
    status: existing.status,
    source,
    sessionId: existing.id,
  })
  if (existing.voided_at !== null) return refuse('voided')
  if (source !== 'oj_epos') return refuse('manual_session')
  if (existing.status === 'approved') return refuse('approved')
  if (existing.status === 'locked') return refuse('locked')
  return { action: 'replace', sessionId: existing.id }
}

export interface RpcIds {
  existingId: string | null
  siteId: string
  sessionDate: string
}

/** The arguments of `till_upsert_cashup_session`: the RPC's own field names, amounts as pounds text. */
export function toRpcArgs(body: TillCashupBody, ids: RpcIds): Record<string, unknown> {
  return {
    p_existing_id: ids.existingId,
    p_site_id: ids.siteId,
    p_session_date: ids.sessionDate,
    p_status: body.status,
    p_notes: body.notes ?? null,
    p_payment_breakdowns: body.payment_breakdowns.map((row) => ({
      payment_type_code: row.payment_type_code,
      payment_type_label: row.payment_type_label,
      expected_amount: penceToPoundsText(row.expected_amount_pence),
      counted_amount: penceToPoundsText(row.counted_amount_pence),
    })),
    // Rows with quantity 0 are dropped here as well as inside the atomic function.
    p_cash_counts: body.cash_counts
      .filter((row) => row.quantity > 0)
      .map((row) => ({
        denomination: penceToPoundsText(row.denomination_pence),
        quantity: row.quantity,
        total_amount: penceToPoundsText(row.denomination_pence * row.quantity),
      })),
    p_sales_breakdowns: body.sales_breakdowns.map((row) => ({
      sales_category: row.sales_category,
      amount: penceToPoundsText(row.amount_pence),
    })),
    p_user_id: SYSTEM_USER_ID,
    p_till_reference: body.till_reference,
    p_till_close_no: body.close_no,
    p_till_closed_by_employee_id: body.closed_by_employee_id,
    p_till_float_amount: penceToPoundsText(body.float_pence),
    p_till_service_charge_amount: penceToPoundsText(body.service_charge_pence),
  }
}

export const ALREADY_EXISTS_MESSAGE = 'A session for this site and date already exists.'
const NOT_WRITABLE_PATTERN = /TILL_CASHUP_NOT_WRITABLE:(voided|manual_session|approved|locked)/

export type RpcRefusal = { kind: 'race' } | { kind: 'not_writable'; reason: NotWritableReason }

/**
 * Reads an RPC error. The race (a row made between the route's read and the insert) and the
 * wrapper's own refusals are business refusals; anything else answers null and is a 500.
 */
export function refusalFromRpcError(error: unknown): RpcRefusal | null {
  const message = typeof (error as { message?: unknown } | null)?.message === 'string' ? (error as { message: string }).message : ''
  if (message.includes(ALREADY_EXISTS_MESSAGE)) return { kind: 'race' }
  const match = NOT_WRITABLE_PATTERN.exec(message)
  if (match) return { kind: 'not_writable', reason: match[1] as NotWritableReason }
  return null
}

export interface PutAnswerInput {
  sessionId: string
  siteId: string
  sessionDate: string
  status: string
  replaced: boolean
}

/** The 200 answer of the PUT (section 15.6). */
export function putAnswer(input: PutAnswerInput) {
  return {
    session_id: input.sessionId,
    site_id: input.siteId,
    session_date: input.sessionDate,
    status: input.status,
    source: 'oj_epos',
    replaced: input.replaced,
  }
}

export interface ReadRow extends ExistingCashup {
  till_reference: string | null
  updated_at: string
}

/** The 200 answer of the GET (section 15.7). `toInstant` turns a stored time into a UTC instant. */
export function readAnswer(sessionDate: string, row: ReadRow | null, toInstant: (value: string | null) => string | null) {
  if (!row) return { exists: false as const, session_date: sessionDate }
  return {
    exists: true as const,
    session_id: row.id,
    session_date: sessionDate,
    status: row.status,
    source: row.source ?? 'manual',
    voided: row.voided_at !== null,
    till_reference: row.till_reference,
    updated_at: toInstant(row.updated_at),
  }
}

/** The `details` of a 409 CASHUP_NOT_WRITABLE. */
export function refusalDetails(decision: Extract<WriteDecision, { action: 'refuse' }>) {
  return {
    reason: decision.reason,
    status: decision.status,
    source: decision.source,
    session_id: decision.sessionId,
  }
}
