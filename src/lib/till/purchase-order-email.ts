import { z } from 'zod'

import { formatDateInLondon, isValidIsoDate } from '@/lib/dateUtils'
import { GUEST, STAFF } from '@/lib/brand/palette'
import { escapeHtml } from '@/lib/email/escape-html'

/**
 * The till's supplier order email (POST /api/till/purchase-orders/send, OJ-EPOS block L03f-2).
 *
 * The till sends the order as data. Everything a supplier reads (subject, HTML, text, PDF) is
 * built here, so a stolen till key can never mail arbitrary content from the pub's mailbox.
 *
 * TILL_SUPPLIER_EMAIL_MODE is the switch: `off` (the default, and anything unrecognised) sends
 * nothing, `test` rewrites every recipient to TILL_SUPPLIER_EMAIL_COPY_TO and says so in the
 * subject, `live` sends as asked. Only go-live step F-14 sets `live`.
 */

export const TILL_PURCHASE_ORDER_COMM_TYPE = 'till_purchase_order'
export const TEST_ORDER_BANNER = 'TEST ORDER, DO NOT PROCESS'

export type SupplierEmailMode = 'off' | 'test' | 'live'
/** What actually goes out: never `off`. */
export type SentMode = 'test' | 'live'

const SINGLE_LINE = /^[^\r\n]+$/

function oneLine(max: number): z.ZodString {
  return z.string().min(1).max(max).regex(SINGLE_LINE)
}

const lineSchema = z
  .object({
    name: z.string().min(1).max(120),
    supplier_code: z.string().min(1).max(40).nullable(),
    pack: z.string().min(1).max(80),
    quantity: z.number().int().min(1).max(9999),
    cost_per_pack_pence: z.number().int().min(0),
    line_total_pence: z.number().int(),
  })
  .strict()

export const tillPurchaseOrderSchema = z
  .object({
    idempotency_key: z.string().uuid(),
    mode: z.enum(['test', 'live']),
    to: z.array(z.string().email()).min(1).max(5),
    cc: z.array(z.string().email()).max(10),
    order: z
      .object({
        number: z.number().int().min(1),
        reference: oneLine(40).nullable(),
        supplier_name: oneLine(80),
        account_number: oneLine(40).nullable(),
        expected_date: z.string().refine((value) => isValidIsoDate(value), { message: 'invalid date' }),
        message: z.string().min(1).max(1000).nullable(),
        lines: z.array(lineSchema).min(1).max(300),
        total_pence: z.number().int(),
      })
      .strict(),
  })
  .strict()

export type TillPurchaseOrderRequest = z.infer<typeof tillPurchaseOrderSchema>
export type TillPurchaseOrder = TillPurchaseOrderRequest['order']

/** Reads TILL_SUPPLIER_EMAIL_MODE. Missing, empty or anything else is `off`. */
export function supplierEmailMode(): SupplierEmailMode {
  const value = process.env.TILL_SUPPLIER_EMAIL_MODE
  return value === 'test' || value === 'live' ? value : 'off'
}

/**
 * The first problem with the figures, or null. A line total that is not quantity times cost, or an
 * order total that is not the sum of the lines, is refused so a figure in the email is never one
 * the till did not hold.
 */
export function orderFigureProblem(order: TillPurchaseOrder): string | null {
  for (let index = 0; index < order.lines.length; index += 1) {
    const line = order.lines[index]
    if (line.line_total_pence !== line.quantity * line.cost_per_pack_pence) {
      return `order.lines.${index}.line_total_pence`
    }
  }
  const sum = order.lines.reduce((total, line) => total + line.line_total_pence, 0)
  return sum === order.total_pence ? null : 'order.total_pence'
}

/**
 * Who receives it. `test`: only the copy address, whatever the till sent. `live`: the first `to`
 * address as `to`; every other `to`, every `cc` and the copy address as `cc`, lower case, no
 * address twice and never the `to` address again.
 */
export function recipientsFor(
  mode: SentMode,
  to: readonly string[],
  cc: readonly string[],
  copyTo: string,
): { to: string; cc: string[] } {
  if (mode === 'test') return { to: copyTo, cc: [] }
  const first = to[0].toLowerCase()
  const seen = new Set<string>([first])
  const rest: string[] = []
  for (const address of [...to.slice(1), ...cc, copyTo]) {
    const lower = address.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    rest.push(lower)
  }
  return { to: first, cc: rest }
}

/** Integer pence as £1,234.56, with a minus sign in front for a negative amount. */
export function formatPence(pence: number): string {
  const sign = pence < 0 ? '-' : ''
  const abs = Math.abs(pence)
  const pounds = Math.floor(abs / 100)
  const rest = String(abs % 100).padStart(2, '0')
  return `${sign}£${pounds.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${rest}`
}

/** "Thursday 3 December 2026", on the London calendar whatever zone the server runs in. */
export function formatExpectedDate(isoDate: string): string {
  // Midday UTC is the same London calendar day in both GMT and BST.
  const instant = `${isoDate}T12:00:00.000Z`
  const weekday = formatDateInLondon(instant, { weekday: 'long' })
  const rest = formatDateInLondon(instant, { day: 'numeric', month: 'long', year: 'numeric' })
  return `${weekday} ${rest}`
}

export function orderSubject(order: TillPurchaseOrder, mode: SentMode): string {
  const base = `Order ${order.number} from The Anchor${order.reference ? ` (${order.reference})` : ''}`
  return mode === 'test' ? `${TEST_ORDER_BANNER}: ${base}` : base
}

const CLOSING = 'Please reply to this email to confirm or with any changes.'

export function buildPurchaseOrderEmail(
  order: TillPurchaseOrder,
  mode: SentMode,
): { subject: string; html: string; text: string } {
  const subject = orderSubject(order, mode)
  const delivery = formatExpectedDate(order.expected_date)
  const total = formatPence(order.total_pence)

  const textLines: string[] = []
  if (mode === 'test') textLines.push(TEST_ORDER_BANNER, '')
  textLines.push(`Order ${order.number} from The Anchor`)
  if (order.reference) textLines.push(`Reference: ${order.reference}`)
  textLines.push(`Supplier: ${order.supplier_name}`)
  if (order.account_number) textLines.push(`Account number: ${order.account_number}`)
  textLines.push(`Expected delivery: ${delivery}`)
  if (order.message) textLines.push('', order.message)
  textLines.push('')
  for (const line of order.lines) {
    const code = line.supplier_code ? ` [${line.supplier_code}]` : ''
    textLines.push(
      `${line.name}${code}, ${line.pack}: ${line.quantity} x ${formatPence(line.cost_per_pack_pence)} = ${formatPence(line.line_total_pence)}`,
    )
  }
  textLines.push('', `Total: ${total}`, 'Prices exclude VAT.', '', CLOSING)
  const text = textLines.join('\n')

  const cell = `padding:6px 8px;border-bottom:1px solid ${GUEST.border};`
  const head = `padding:6px 8px;border-bottom:2px solid ${STAFF.textMuted};text-align:left;`
  const rows = order.lines
    .map(
      (line) => `<tr>
<td style="${cell}">${escapeHtml(line.name)}</td>
<td style="${cell}">${line.supplier_code ? escapeHtml(line.supplier_code) : ''}</td>
<td style="${cell}">${escapeHtml(line.pack)}</td>
<td style="${cell}text-align:right;">${line.quantity}</td>
<td style="${cell}text-align:right;">${formatPence(line.cost_per_pack_pence)}</td>
<td style="${cell}text-align:right;">${formatPence(line.line_total_pence)}</td>
</tr>`,
    )
    .join('\n')

  const messageHtml = order.message
    ? `<p style="white-space:pre-wrap;">${escapeHtml(order.message)}</p>`
    : ''
  const banner =
    mode === 'test'
      ? `<p style="font-weight:bold;color:${GUEST.danger};">${TEST_ORDER_BANNER}</p>`
      : ''

  const html = `<!DOCTYPE html>
<html lang="en-GB"><body style="font-family:Arial,Helvetica,sans-serif;color:${GUEST.text};font-size:14px;">
${banner}
<h1 style="font-size:18px;">Order ${order.number} from The Anchor</h1>
<p>
${order.reference ? `Reference: ${escapeHtml(order.reference)}<br>` : ''}
Supplier: ${escapeHtml(order.supplier_name)}<br>
${order.account_number ? `Account number: ${escapeHtml(order.account_number)}<br>` : ''}
Expected delivery: ${escapeHtml(delivery)}
</p>
${messageHtml}
<table style="border-collapse:collapse;width:100%;">
<thead><tr>
<th style="${head}">Item</th><th style="${head}">Code</th><th style="${head}">Pack</th>
<th style="${head}text-align:right;">Quantity</th><th style="${head}text-align:right;">Cost per pack</th><th style="${head}text-align:right;">Line total</th>
</tr></thead>
<tbody>
${rows}
</tbody>
<tfoot><tr>
<td colspan="5" style="padding:8px;text-align:right;font-weight:bold;">Total</td>
<td style="padding:8px;text-align:right;font-weight:bold;">${total}</td>
</tr></tfoot>
</table>
<p style="color:${STAFF.textMuted};">Prices exclude VAT.</p>
<p>${CLOSING}</p>
</body></html>`

  return { subject, html, text }
}
