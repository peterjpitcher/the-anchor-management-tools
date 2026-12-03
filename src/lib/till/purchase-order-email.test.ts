import { afterEach, describe, expect, it } from 'vitest'

import {
  TEST_ORDER_BANNER,
  buildPurchaseOrderEmail,
  formatPence,
  orderFigureProblem,
  recipientsFor,
  supplierEmailMode,
  tillPurchaseOrderSchema,
} from '@/lib/till/purchase-order-email'
import { tillPurchaseOrderBody } from '../../../tests/fixtures/tillPurchaseOrder'

function parse(mutate: (body: Record<string, any>) => void) {
  const body = tillPurchaseOrderBody()
  mutate(body)
  return tillPurchaseOrderSchema.safeParse(body)
}

function lineOf(quantity: unknown) {
  return { name: 'Item', supplier_code: null, pack: 'Each', quantity, cost_per_pack_pence: 100, line_total_pence: 100 }
}

describe('tillPurchaseOrderSchema', () => {
  it('accepts a full order with made-up addresses', () => {
    expect(tillPurchaseOrderSchema.safeParse(tillPurchaseOrderBody()).success).toBe(true)
  })

  it('accepts null optionals and no cc', () => {
    const result = parse((b) => {
      b.cc = []
      b.order.reference = null
      b.order.account_number = null
      b.order.message = null
    })
    expect(result.success).toBe(true)
  })

  it('refuses an unknown key at the top and in the order and a line', () => {
    expect(parse((b) => { b.html = '<b>x</b>' }).success).toBe(false)
    expect(parse((b) => { b.order.extra = 1 }).success).toBe(false)
    expect(parse((b) => { b.order.lines[0].extra = 1 }).success).toBe(false)
  })

  it('refuses a sixth to, an eleventh cc, a bad address and no to', () => {
    expect(parse((b) => { b.to = Array.from({ length: 6 }, (_, i) => `a${i}@brewery.example.test`) }).success).toBe(false)
    expect(parse((b) => { b.cc = Array.from({ length: 11 }, (_, i) => `a${i}@brewery.example.test`) }).success).toBe(false)
    expect(parse((b) => { b.to = ['not an address'] }).success).toBe(false)
    expect(parse((b) => { b.to = [] }).success).toBe(false)
  })

  it('refuses a 301st line and no lines', () => {
    expect(parse((b) => { b.order.lines = Array.from({ length: 301 }, () => lineOf(1)) }).success).toBe(false)
    expect(parse((b) => { b.order.lines = Array.from({ length: 300 }, () => lineOf(1)) }).success).toBe(true)
    expect(parse((b) => { b.order.lines = [] }).success).toBe(false)
  })

  it('refuses a quantity of 0, 10000 or 1.5 and accepts 1 and 9999', () => {
    for (const quantity of [0, 10000, 1.5]) {
      expect(parse((b) => { b.order.lines = [lineOf(quantity)] }).success).toBe(false)
    }
    for (const quantity of [1, 9999]) {
      expect(parse((b) => { b.order.lines = [lineOf(quantity)] }).success).toBe(true)
    }
  })

  it('refuses a line break in a one line field', () => {
    expect(parse((b) => { b.order.reference = 'a\nb' }).success).toBe(false)
    expect(parse((b) => { b.order.supplier_name = 'a\rb' }).success).toBe(false)
    expect(parse((b) => { b.order.account_number = 'a\nb' }).success).toBe(false)
  })

  it('refuses an expected date that is not a real date', () => {
    for (const date of ['2026-02-30', '2026-13-01', '3 December 2026', '']) {
      expect(parse((b) => { b.order.expected_date = date }).success).toBe(false)
    }
  })

  it('refuses a bad key, a bad mode and an order number of 0', () => {
    expect(parse((b) => { b.idempotency_key = 'abc' }).success).toBe(false)
    expect(parse((b) => { b.mode = 'off' }).success).toBe(false)
    expect(parse((b) => { b.order.number = 0 }).success).toBe(false)
  })
})

describe('supplierEmailMode', () => {
  const original = process.env.TILL_SUPPLIER_EMAIL_MODE
  afterEach(() => {
    if (original === undefined) delete process.env.TILL_SUPPLIER_EMAIL_MODE
    else process.env.TILL_SUPPLIER_EMAIL_MODE = original
  })

  it.each([
    [undefined, 'off'],
    ['', 'off'],
    ['off', 'off'],
    ['test', 'test'],
    ['live', 'live'],
    ['LIVE', 'off'],
    ['yes', 'off'],
  ])('%s reads as %s', (value, expected) => {
    if (value === undefined) delete process.env.TILL_SUPPLIER_EMAIL_MODE
    else process.env.TILL_SUPPLIER_EMAIL_MODE = value
    expect(supplierEmailMode()).toBe(expected)
  })
})

describe('orderFigureProblem', () => {
  it('accepts the fixture', () => {
    expect(orderFigureProblem(tillPurchaseOrderBody().order as never)).toBeNull()
  })

  it('names a line total that is not quantity times cost, and a wrong order total', () => {
    const line = tillPurchaseOrderBody().order
    line.lines[1].line_total_pence = 1
    expect(orderFigureProblem(line)).toBe('order.lines.1.line_total_pence')
    const total = tillPurchaseOrderBody().order
    total.total_pence = 1
    expect(orderFigureProblem(total)).toBe('order.total_pence')
  })
})

describe('recipientsFor', () => {
  it('in test, only the copy address whatever was sent', () => {
    expect(recipientsFor('test', ['a@x.test', 'b@x.test'], ['c@x.test'], 'copy@x.test')).toEqual({ to: 'copy@x.test', cc: [] })
  })

  it('in live, splits to and cc, adds the copy once and never repeats the to address', () => {
    expect(
      recipientsFor('live', ['Orders@X.test', 'depot@x.test', 'ORDERS@x.test'], ['Accounts@x.test', 'DEPOT@x.test', 'accounts@X.test'], 'Copy@x.test'),
    ).toEqual({ to: 'orders@x.test', cc: ['depot@x.test', 'accounts@x.test', 'copy@x.test'] })
  })

  it('in live, does not add the copy address twice when the till already sent it', () => {
    expect(recipientsFor('live', ['a@x.test'], ['COPY@x.test'], 'copy@x.test')).toEqual({ to: 'a@x.test', cc: ['copy@x.test'] })
  })

  it('in live, leaves the copy out of cc when it is the to address', () => {
    expect(recipientsFor('live', ['copy@x.test'], [], 'COPY@x.test')).toEqual({ to: 'copy@x.test', cc: [] })
  })
})

describe('formatPence', () => {
  it('formats with a pound sign, grouping and two places', () => {
    expect(formatPence(0)).toBe('£0.00')
    expect(formatPence(5)).toBe('£0.05')
    expect(formatPence(123456)).toBe('£1,234.56')
    expect(formatPence(-250)).toBe('-£2.50')
  })
})

describe('buildPurchaseOrderEmail', () => {
  const order = tillPurchaseOrderBody().order

  it.each(['test', 'live'] as const)('renders the fixture in %s with nothing broken in it', (mode) => {
    const { subject, html, text } = buildPurchaseOrderEmail(order, mode)
    for (const output of [subject, html, text]) {
      expect(output).not.toMatch(/undefined|NaN|Invalid Date|null/)
    }
    expect(subject).toContain('Order 42 from The Anchor (Weekend top up)')
    expect(text).toContain('Total: £416.75')
    expect(text).not.toContain('£0.00')
    expect(html).toContain('£416.75')
    for (const needle of ['Example Brewery &amp; Sons', 'ACC-0001', 'Thursday 3 December 2026', 'Example Bitter 11g', 'EB11', 'Cask 11 gallon', '£105.50', '£211.00', 'Prices exclude VAT', 'Please reply to this email to confirm or with any changes.']) {
      expect(html).toContain(needle)
    }
    expect(text).toContain('Thursday 3 December 2026')
    expect(text).toContain('Prices exclude VAT.')
    expect(text).toContain('Please deliver to the back door.')
  })

  it('marks a test order in the subject and the first line, and a live one not at all', () => {
    const test = buildPurchaseOrderEmail(order, 'test')
    expect(test.subject.startsWith(`${TEST_ORDER_BANNER}: `)).toBe(true)
    expect(test.text.split('\n')[0]).toBe(TEST_ORDER_BANNER)
    expect(test.html).toContain(TEST_ORDER_BANNER)
    const live = buildPurchaseOrderEmail(order, 'live')
    expect(live.subject.startsWith('Order 42')).toBe(true)
    expect(live.text).not.toContain(TEST_ORDER_BANNER)
    expect(live.html).not.toContain(TEST_ORDER_BANNER)
  })

  it('leaves out a reference, an account number and a message when there are none', () => {
    const bare = { ...order, reference: null, account_number: null, message: null }
    const { subject, html, text } = buildPurchaseOrderEmail(bare, 'live')
    expect(subject).toBe('Order 42 from The Anchor')
    expect(text).not.toContain('Reference')
    expect(text).not.toContain('Account number')
    expect(html).not.toContain('Account number')
  })

  it('escapes markup in a product name and in the message', () => {
    const risky = {
      ...order,
      message: 'Call <b>me</b>',
      lines: [{ ...order.lines[0], name: 'Pale <b>Ale</b>', supplier_code: '<i>x</i>' }],
      total_pence: order.lines[0].line_total_pence,
    }
    const { html } = buildPurchaseOrderEmail(risky, 'live')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('<i>')
    expect(html).toContain('Pale &lt;b&gt;Ale&lt;/b&gt;')
    expect(html).toContain('Call &lt;b&gt;me&lt;/b&gt;')
  })

  it('gives the weekday for a BST date and a GMT date', () => {
    expect(buildPurchaseOrderEmail({ ...order, expected_date: '2026-07-01' }, 'live').text).toContain('Wednesday 1 July 2026')
    expect(buildPurchaseOrderEmail({ ...order, expected_date: '2026-10-25' }, 'live').text).toContain('Sunday 25 October 2026')
    expect(buildPurchaseOrderEmail({ ...order, expected_date: '2026-03-29' }, 'live').text).toContain('Sunday 29 March 2026')
    expect(buildPurchaseOrderEmail({ ...order, expected_date: '2026-12-31' }, 'live').text).toContain('Thursday 31 December 2026')
  })
})
