import PDFDocument from 'pdfkit'

import { GUEST, STAFF } from '@/lib/brand/palette'
import { pdfSafeText } from '@/lib/events/guest-list-pdf'
import { ANCHOR_LOGO_ASPECT_RATIO } from '@/lib/pdf/anchor-logo'
import {
  TEST_ORDER_BANNER,
  formatExpectedDate,
  formatPence,
  type SentMode,
  type TillPurchaseOrder,
} from '@/lib/till/purchase-order-email'

const PAGE_MARGIN = 40
const LOGO_WIDTH = 84
const LOGO_GAP = 12
const ROW_PADDING = 3

/**
 * The supplier's copy of an order as an A4 PDF, in the style of the kitchen summary: the pub's
 * mark, the order's details, then the line table, which runs onto further pages with its header
 * repeated. `test` puts a banner across the top of every page. No venue address is printed.
 */
export async function generatePurchaseOrderPdf(
  order: TillPurchaseOrder,
  mode: SentMode,
  options: { logoDataUri?: string } = {},
): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: PAGE_MARGIN, bufferPages: true })
  const chunks: Buffer[] = []
  doc.on('data', (chunk: Buffer) => chunks.push(chunk))
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))))

  const left = PAGE_MARGIN
  const right = doc.page.width - PAGE_MARGIN
  const bottom = doc.page.height - PAGE_MARGIN
  const width = right - left
  const titleWidth = options.logoDataUri ? width - LOGO_WIDTH - LOGO_GAP : width

  // Column x positions and widths: item, code, pack, quantity, cost, total.
  const widths = [width * 0.3, width * 0.12, width * 0.18, width * 0.1, width * 0.15, width * 0.15]
  const xs = widths.map((_, i) => left + widths.slice(0, i).reduce((a, b) => a + b, 0))
  const heads = ['Item', 'Code', 'Pack', 'Quantity', 'Cost per pack', 'Line total']
  const aligns = ['left', 'left', 'left', 'right', 'right', 'right'] as const

  const drawTableHeader = () => {
    doc.font('Helvetica-Bold').fontSize(9).fillColor(STAFF.text)
    const y = doc.y
    heads.forEach((label, i) => {
      doc.text(label, xs[i] + 2, y, { width: widths[i] - 4, align: aligns[i] })
    })
    doc.y = y + 14
    doc.moveTo(left, doc.y).lineTo(right, doc.y).strokeColor(STAFF.textSubtle).stroke()
    doc.y += 3
  }

  const drawPageTop = (first: boolean) => {
    if (mode === 'test') {
      doc.font('Helvetica-Bold').fontSize(12).fillColor(GUEST.danger)
        .text(TEST_ORDER_BANNER, left, PAGE_MARGIN, { width, align: 'center' })
      doc.y += 6
    }
    const top = doc.y
    if (options.logoDataUri) {
      doc.image(options.logoDataUri, right - LOGO_WIDTH, top, {
        width: LOGO_WIDTH,
        height: LOGO_WIDTH / ANCHOR_LOGO_ASPECT_RATIO,
      })
    }
    doc.font('Helvetica-Bold').fontSize(16).fillColor(STAFF.text)
      .text(`Purchase order ${order.number}`, left, top, { width: titleWidth })
    if (first) {
      doc.font('Helvetica').fontSize(10).fillColor(STAFF.text)
      const detail = (text: string) => doc.text(pdfSafeText(text), left, doc.y + 2, { width: titleWidth })
      if (order.reference) detail(`Reference: ${order.reference}`)
      detail(`Supplier: ${order.supplier_name}`)
      if (order.account_number) detail(`Account number: ${order.account_number}`)
      detail(`Expected delivery: ${formatExpectedDate(order.expected_date)}`)
      if (order.message) {
        doc.y += 4
        // pdfSafeText turns a line break into a question mark, so make each line safe on its own.
        const message = order.message.split(/\r?\n/).map((part) => pdfSafeText(part)).join('\n')
        doc.text(message, left, doc.y + 2, { width: titleWidth })
      }
    }
    const minBelowLogo = options.logoDataUri ? top + LOGO_WIDTH / ANCHOR_LOGO_ASPECT_RATIO + 6 : 0
    doc.y = Math.max(doc.y + 8, minBelowLogo)
    drawTableHeader()
  }

  const ensureRoom = (height: number) => {
    if (doc.y + height > bottom) {
      doc.addPage()
      drawPageTop(false)
    }
  }

  drawPageTop(true)

  doc.font('Helvetica').fontSize(9)
  for (const line of order.lines) {
    const cells = [
      pdfSafeText(line.name),
      pdfSafeText(line.supplier_code ?? ''),
      pdfSafeText(line.pack),
      String(line.quantity),
      formatPence(line.cost_per_pack_pence),
      formatPence(line.line_total_pence),
    ]
    doc.font('Helvetica').fontSize(9)
    const rowHeight = Math.max(...cells.map((c, i) => doc.heightOfString(c, { width: widths[i] - 4 }))) + ROW_PADDING * 2
    ensureRoom(rowHeight)
    const y = doc.y + ROW_PADDING
    doc.fillColor(STAFF.text)
    cells.forEach((cell, i) => {
      doc.text(cell, xs[i] + 2, y, { width: widths[i] - 4, align: aligns[i] })
    })
    doc.y = y + rowHeight - ROW_PADDING
  }

  ensureRoom(50)
  doc.moveTo(left, doc.y + 2).lineTo(right, doc.y + 2).strokeColor(STAFF.textSubtle).stroke()
  doc.font('Helvetica-Bold').fontSize(11).fillColor(STAFF.text)
    .text(`Total: ${formatPence(order.total_pence)}`, left, doc.y + 8, { width, align: 'right' })
  doc.font('Helvetica').fontSize(9).fillColor(STAFF.textMuted)
    .text('Prices exclude VAT', left, doc.y + 2, { width, align: 'right' })

  const range = doc.bufferedPageRange()
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i)
    // Text below the bottom margin would otherwise start a new page.
    doc.page.margins.bottom = 0
    doc.font('Helvetica').fontSize(8).fillColor(STAFF.textMuted)
      .text(`Page ${i - range.start + 1} of ${range.count}`, left, bottom + 8, { width, align: 'right', lineBreak: false })
  }

  doc.end()
  return done
}
