import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * POST /api/till/purchase-orders/send (OJ-EPOS block L03f-2). The real key guard runs with the key
 * table and the email log behind one fake admin client; sendEmail is mocked, so nothing is sent.
 * Every address and name is made up.
 */

type Result = { data: unknown; error: unknown; count?: number }
type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: string | null }

const state = vi.hoisted(() => ({
  keyRows: [] as KeyRow[],
  logLookups: [] as Array<Array<[string, unknown]>>,
  logResult: { data: null, error: null } as { data: unknown; error: unknown },
  logThrows: false,
}))

function chain(table: string) {
  const c: Record<string, unknown> = {}
  const filters: Array<[string, unknown]> = []
  let action = 'select'
  for (const method of ['insert', 'update', 'upsert', 'delete']) {
    c[method] = () => {
      action = method
      return c
    }
  }
  for (const method of ['select', 'is', 'in', 'order', 'range', 'limit', 'lt', 'filter']) {
    c[method] = () => c
  }
  for (const method of ['eq', 'neq', 'gte']) {
    c[method] = (column: string, value: unknown) => {
      filters.push([`${method}:${column}`, value])
      return c
    }
  }
  const settle = (): Promise<Result> => {
    if (table === 'api_keys') {
      return Promise.resolve(action === 'update' ? { data: { id: 'key-1' }, error: null } : { data: state.keyRows, error: null })
    }
    if (table === 'api_usage') return Promise.resolve({ data: null, error: null, count: 0 })
    if (table === 'email_messages') {
      state.logLookups.push(filters)
      if (state.logThrows) return Promise.reject(new Error('database down'))
      return Promise.resolve(state.logResult)
    }
    return Promise.resolve({ data: null, error: null })
  }
  c.single = settle
  c.maybeSingle = settle
  c.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) => settle().then(resolve, reject)
  return c
}

const sendEmailMock = vi.hoisted(() => vi.fn())

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (table: string) => chain(table) }) }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: sendEmailMock }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { logger } from '@/lib/logger'
import { POST } from '@/app/api/till/purchase-orders/send/route'
import { FIXTURE_KEY, tillPurchaseOrderBody } from '../../../../../../tests/fixtures/tillPurchaseOrder'

const TILL_KEY: KeyRow = {
  id: 'key-1',
  name: 'Till',
  permissions: ['write:till_purchase_orders'],
  rate_limit: 5000,
  is_active: true,
  expires_at: null,
}
const COPY = 'Manager@Copy.example.test'
// The fixture's three supplier addresses, in mixed case and with stray spaces on purpose.
const ALLOWED = ' Orders@Brewery.example.test , DEPOT@brewery.example.test,accounts@brewery.example.test '

function request(body: unknown = tillPurchaseOrderBody()): NextRequest {
  return new NextRequest('https://management.example.com/api/till/purchase-orders/send', {
    method: 'POST',
    headers: { 'x-api-key': 'secret', 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const sentOk = { success: true, messageId: 'msg-1', emailMessageId: 'row-1' }

beforeEach(() => {
  vi.clearAllMocks()
  state.keyRows = [TILL_KEY]
  state.logLookups = []
  state.logResult = { data: null, error: null }
  state.logThrows = false
  process.env.TILL_SUPPLIER_EMAIL_MODE = 'live'
  process.env.TILL_SUPPLIER_EMAIL_COPY_TO = COPY
  process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS = ALLOWED
  sendEmailMock.mockResolvedValue(sentOk)
})

afterEach(() => {
  delete process.env.TILL_SUPPLIER_EMAIL_MODE
  delete process.env.TILL_SUPPLIER_EMAIL_COPY_TO
  delete process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS
})

describe('the guard', () => {
  it('refuses a request with no valid key', async () => {
    state.keyRows = []
    expect((await POST(request())).status).toBe(401)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses a key holding only the wildcard', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['*'] }]
    const response = await POST(request())
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'FORBIDDEN' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses a key holding another till scope only', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['write:till_alerts', 'read:till_staff', 'till:foh'] }]
    expect((await POST(request())).status).toBe(403)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('the switch', () => {
  it.each([undefined, '', 'off', 'LIVE', 'maybe'])('mode %s answers 409 and sends nothing', async (value) => {
    if (value === undefined) delete process.env.TILL_SUPPLIER_EMAIL_MODE
    else process.env.TILL_SUPPLIER_EMAIL_MODE = value
    const response = await POST(request())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'SUPPLIER_EMAIL_OFF' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(state.logLookups).toEqual([])
  })

  it.each(['test', 'live'])('%s with no copy address answers 503 and sends nothing', async (mode) => {
    process.env.TILL_SUPPLIER_EMAIL_MODE = mode
    delete process.env.TILL_SUPPLIER_EMAIL_COPY_TO
    const response = await POST(request())
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'SUPPLIER_EMAIL_NOT_CONFIGURED' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('in test mode', () => {
  beforeEach(() => {
    process.env.TILL_SUPPLIER_EMAIL_MODE = 'test'
  })

  it('sends once, only to the copy address, marked as a test, with one PDF', async () => {
    const response = await POST(request(tillPurchaseOrderBody({ mode: 'live' })))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const options = sendEmailMock.mock.calls[0][0]
    expect(options.to).toBe(COPY)
    expect(options.cc).toEqual([])
    expect(options.subject.startsWith('TEST ORDER, DO NOT PROCESS: Order 42 from The Anchor')).toBe(true)
    expect(options.attachments).toHaveLength(1)
    expect(options.attachments[0]).toMatchObject({ name: 'Order-42.pdf', contentType: 'application/pdf' })
    expect(options.attachments[0].content.subarray(0, 4).toString()).toBe('%PDF')
    expect(options.commType).toBe('till_purchase_order')
    expect(options.requireLog).toBe(true)
    expect(options.idempotencyKey).toBe(FIXTURE_KEY)
    expect(options.metadata).toEqual({ idempotency_key: FIXTURE_KEY, order_number: 42, mode: 'test', line_count: 3 })
    expect(JSON.stringify(options.metadata)).not.toMatch(/@|41675|£/)
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { message_id: 'msg-1', email_message_id: 'row-1', mode: 'test', to: [COPY], cc: [], replayed: false },
    })
  })
})

describe('in live mode', () => {
  it('sends the split, de-duplicated recipients with the copy address in cc', async () => {
    const response = await POST(request())
    expect(response.status).toBe(200)
    const options = sendEmailMock.mock.calls[0][0]
    expect(options.to).toBe('orders@brewery.example.test')
    expect(options.cc).toEqual(['depot@brewery.example.test', 'accounts@brewery.example.test', 'manager@copy.example.test'])
    expect(options.subject).toBe('Order 42 from The Anchor (Weekend top up)')
    expect(options.metadata.mode).toBe('live')
    await expect(response.json()).resolves.toMatchObject({ data: { mode: 'live', to: ['orders@brewery.example.test'], replayed: false } })
  })

  it('sends as a test when the till asked for a test', async () => {
    const response = await POST(request(tillPurchaseOrderBody({ mode: 'test' })))
    expect(response.status).toBe(200)
    const options = sendEmailMock.mock.calls[0][0]
    expect(options.to).toBe(COPY)
    expect(options.cc).toEqual([])
    expect(options.subject.startsWith('TEST ORDER, DO NOT PROCESS')).toBe(true)
    await expect(response.json()).resolves.toMatchObject({ data: { mode: 'test' } })
  })
})

describe('the supplier allow-list in live mode', () => {
  async function expectRefused(): Promise<void> {
    const response = await POST(request())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'SUPPLIER_EMAIL_RECIPIENT_NOT_ALLOWED' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(state.logLookups).toEqual([])
  }

  it.each([undefined, '', '   ', ' , '])('an empty or unset list (%j) refuses every address and sends nothing', async (value) => {
    if (value === undefined) delete process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS
    else process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS = value
    await expectRefused()
  })

  it('sends when every supplier address is listed, whatever the case or spacing', async () => {
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
  })

  it('refuses the whole send when one supplier address is not listed', async () => {
    process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS = 'orders@brewery.example.test,depot@brewery.example.test'
    await expectRefused()
  })

  it('refuses when only a different address is listed', async () => {
    process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS = 'someone-else@example.test'
    await expectRefused()
  })

  it('does not need the copy address on the list, because it is the pub\'s own', async () => {
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(sendEmailMock.mock.calls[0][0].cc).toContain('manager@copy.example.test')
  })

  it('logs the refusal without naming an address', async () => {
    await (async () => {
      delete process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS
      await POST(request())
    })()
    const calls = vi.mocked(logger.error).mock.calls
    expect(calls).toHaveLength(1)
    expect(JSON.stringify(calls)).toContain('TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS')
    expect(JSON.stringify(calls)).not.toMatch(/@|example\.test/)
  })

  it('does not apply when the order goes out as a test: still only to the copy address', async () => {
    delete process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS
    const response = await POST(request(tillPurchaseOrderBody({ mode: 'test' })))
    expect(response.status).toBe(200)
    expect(sendEmailMock.mock.calls[0][0].to).toBe(COPY)
    expect(sendEmailMock.mock.calls[0][0].cc).toEqual([])
  })

  it('does not apply in test mode, where an empty list still sends only to the copy address', async () => {
    process.env.TILL_SUPPLIER_EMAIL_MODE = 'test'
    delete process.env.TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(sendEmailMock.mock.calls[0][0].to).toBe(COPY)
  })

  it('off sends nothing whatever the list holds', async () => {
    process.env.TILL_SUPPLIER_EMAIL_MODE = 'off'
    expect((await POST(request())).status).toBe(409)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('a bad order', () => {
  it('answers 400 INVALID_ORDER with a path and not the body', async () => {
    const body = tillPurchaseOrderBody()
    body.to = ['not-an-address-secret']
    const response = await POST(request(body))
    expect(response.status).toBe(400)
    const text = await response.text()
    expect(text).toContain('INVALID_ORDER')
    expect(text).toContain('to.0')
    expect(text).not.toContain('not-an-address-secret')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not JSON', async () => {
    const response = await POST(request('{nope'))
    expect(response.status).toBe(400)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses a line total that does not add up', async () => {
    const body = tillPurchaseOrderBody()
    body.order.lines[0].line_total_pence = 1
    const response = await POST(request(body))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'INVALID_ORDER', details: { path: 'order.lines.0.line_total_pence' } } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses an order total that does not add up', async () => {
    const body = tillPurchaseOrderBody()
    body.order.total_pence = 1
    const response = await POST(request(body))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'INVALID_ORDER', details: { path: 'order.total_pence' } } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('a repeated key', () => {
  const earlier = {
    id: 'row-9',
    resend_message_id: 'msg-9',
    to_address: 'orders@brewery.example.test',
    metadata: { mode: 'live', idempotency_key: FIXTURE_KEY },
  }

  it('answers with the earlier send and sends nothing', async () => {
    state.logResult = { data: earlier, error: null }
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(sendEmailMock).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: {
        message_id: 'msg-9',
        email_message_id: 'row-9',
        mode: 'live',
        to: ['orders@brewery.example.test'],
        cc: [],
        replayed: true,
      },
    })
  })

  it('looks for the same key and the mode about to be sent, excluding failures, within 14 days', async () => {
    await POST(request())
    expect(state.logLookups).toHaveLength(1)
    const filters = Object.fromEntries(state.logLookups[0])
    expect(filters['eq:comm_type']).toBe('till_purchase_order')
    expect(filters['eq:metadata->>idempotency_key']).toBe(FIXTURE_KEY)
    expect(filters['eq:metadata->>mode']).toBe('live')
    expect(filters['neq:status']).toBe('failed')
    const age = Date.now() - new Date(filters['gte:created_at'] as string).getTime()
    expect(Math.abs(age - 14 * 24 * 60 * 60 * 1000)).toBeLessThan(60 * 1000)
  })

  it('matches on test when the order is going out as a test, so a test row never stops a live send', async () => {
    await POST(request(tillPurchaseOrderBody({ mode: 'test' })))
    expect(Object.fromEntries(state.logLookups[0])['eq:metadata->>mode']).toBe('test')
    state.logLookups = []
    await POST(request(tillPurchaseOrderBody({ mode: 'live' })))
    expect(Object.fromEntries(state.logLookups[0])['eq:metadata->>mode']).toBe('live')
    // With no live row found, the live send goes ahead.
    expect(sendEmailMock).toHaveBeenCalledTimes(2)
  })

  it('refuses, sending nothing, when the repeat check cannot be made', async () => {
    state.logResult = { data: null, error: { message: 'boom' } }
    const response = await POST(request())
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'EMAIL_NOT_SENT', details: { uncertain: false } } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses, sending nothing, when the repeat check throws', async () => {
    state.logThrows = true
    const response = await POST(request())
    expect(response.status).toBe(502)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('when sendEmail does not succeed', () => {
  it('a definite refusal answers 502 EMAIL_NOT_SENT with uncertain false', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'Email sending is currently suspended', code: 'email_suspended' })
    const response = await POST(request())
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: { code: 'EMAIL_NOT_SENT', details: { code: 'email_suspended', uncertain: false } },
    })
  })

  it('an uncertain failure answers 502 SENT_NOT_LOGGED with uncertain true', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'timeout', uncertain: true })
    const response = await POST(request())
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'SENT_NOT_LOGGED', details: { uncertain: true } } })
  })

  // LA18: how sendEmail now reports a Microsoft Graph send whose log failed (Graph gives no id).
  it('a Graph send that could not be logged answers 502 SENT_NOT_LOGGED with uncertain true', async () => {
    sendEmailMock.mockResolvedValue({ success: false, uncertain: true, error: 'Email sent state could not be logged', emailMessageId: null })
    const response = await POST(request())
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'SENT_NOT_LOGGED', details: { uncertain: true } } })
  })

  it('a throw answers 502 SENT_NOT_LOGGED with uncertain true and does not reach the guard', async () => {
    sendEmailMock.mockRejectedValue(new Error('Email sent state could not be logged'))
    const response = await POST(request())
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'SENT_NOT_LOGGED', details: { uncertain: true } } })
  })

  it('a send with no log row answers 502 SENT_NOT_LOGGED', async () => {
    sendEmailMock.mockResolvedValue({ success: true, messageId: 'msg-1', emailMessageId: null })
    const response = await POST(request())
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'SENT_NOT_LOGGED', details: { uncertain: true } } })
  })
})

describe('logging', () => {
  it('never gives the logger an address', async () => {
    await POST(request())
    sendEmailMock.mockResolvedValue({ success: false, error: 'x', code: 'recipient_rejected' })
    await POST(request())
    sendEmailMock.mockRejectedValue(new Error('x'))
    await POST(request())
    state.logResult = { data: { id: 'r', resend_message_id: 'm', to_address: 'orders@brewery.example.test', metadata: { mode: 'live' } }, error: null }
    await POST(request())
    const calls = [
      ...vi.mocked(logger.info).mock.calls,
      ...vi.mocked(logger.error).mock.calls,
      ...vi.mocked(logger.warn).mock.calls,
    ]
    expect(calls.length).toBeGreaterThan(0)
    const everything = JSON.stringify(calls)
    expect(everything).not.toMatch(/@/)
    expect(everything).not.toContain('example.test')
  })
})
