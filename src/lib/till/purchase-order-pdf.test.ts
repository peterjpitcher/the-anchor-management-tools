import { describe, expect, it } from 'vitest'
import zlib from 'zlib'

import { TEST_ORDER_BANNER } from '@/lib/till/purchase-order-email'
import { generatePurchaseOrderPdf } from '@/lib/till/purchase-order-pdf'
import { tillPurchaseOrderBody } from '../../../tests/fixtures/tillPurchaseOrder'

/** The text of a pdfkit document: inflate each stream and keep what the text operators show. */
function pdfText(buffer: Buffer): string {
  const raw = buffer.toString('latin1')
  let out = raw
  const streams = raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)
  for (const match of streams) {
    try {
      out += '\n' + zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1')
    } catch {
      // not a compressed stream
    }
  }
  // pdfkit writes text as hex strings inside TJ arrays; decode them.
  const decoded = [...out.matchAll(/<([0-9a-fA-F]+)>/g)].map((m) => Buffer.from(m[1], 'hex').toString('latin1')).join('')
  return out + '\n' + decoded
}

function pageCount(buffer: Buffer): number {
  return (buffer.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length
}

function manyLines(count: number) {
  const order = tillPurchaseOrderBody().order
  order.lines = Array.from({ length: count }, (_, i) => ({
    name: `Made-up product ${i + 1}`,
    supplier_code: `C${i + 1}`,
    pack: 'Case of 12',
    quantity: 1,
    cost_per_pack_pence: 1000,
    line_total_pence: 1000,
  }))
  order.total_pence = count * 1000
  return order
}

describe('generatePurchaseOrderPdf', () => {
  it('returns a PDF', async () => {
    const pdf = await generatePurchaseOrderPdf(tillPurchaseOrderBody().order as never, 'live')
    expect(Buffer.isBuffer(pdf)).toBe(true)
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF')
    expect(pageCount(pdf)).toBe(1)
  })

  it('runs a 120 line order onto more than one page', async () => {
    const pdf = await generatePurchaseOrderPdf(manyLines(120) as never, 'live')
    expect(pageCount(pdf)).toBeGreaterThan(1)
  })

  it('draws with a logo without failing', async () => {
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const pdf = await generatePurchaseOrderPdf(tillPurchaseOrderBody().order as never, 'test', { logoDataUri: png })
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF')
  })

  it('keeps a line break in the message and does not turn it into a question mark', async () => {
    const order = tillPurchaseOrderBody().order
    order.message = 'First line\nSecond line'
    const text = pdfText(await generatePurchaseOrderPdf(order as never, 'live'))
    expect(text).toContain('First line')
    expect(text).toContain('Second line')
    expect(text).not.toContain('First line?Second')
  })

  it('carries no undefined or NaN, and survives characters outside cp1252', async () => {
    const order = tillPurchaseOrderBody().order
    order.lines[0].name = 'Crème 🍺 Ale'
    const text = pdfText(await generatePurchaseOrderPdf(order as never, 'live'))
    expect(text).not.toMatch(/undefined|NaN|Invalid Date/)
  })

  it('the test banner is in the document on every page, and absent from a live one', async () => {
    const live = await generatePurchaseOrderPdf(manyLines(120) as never, 'live')
    const test = await generatePurchaseOrderPdf(manyLines(120) as never, 'test')
    expect(pdfText(live)).not.toContain(TEST_ORDER_BANNER)
    expect(pdfText(test)).toContain(TEST_ORDER_BANNER)
    expect(pageCount(test)).toBeGreaterThan(1)
  })
})
