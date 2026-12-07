import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * POST /api/till/report-emails/send (OJ-EPOS block L16). The real key guard runs with the key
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
import { POST } from '@/app/api/till/report-emails/send/route'

const TILL_KEY: KeyRow = {
  id: 'key-1',
  name: 'Till',
  permissions: ['write:till_report_emails'],
  rate_limit: 5000,
  is_active: true,
  expires_at: null,
}
const ALERT = 'Alerts@Example.test'

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'cashup',
    period: '2027-01-14',
    to: ['owner@example.test'],
    subject: 'Cash-up for Thursday 14 January 2027',
    html: '<p>Takings were 1,234.56</p>',
    text: 'Takings were 1,234.56',
    idempotency_key: 'cashup:2027-01-14:1',
    ...overrides,
  }
}

function request(payload: unknown = body()): NextRequest {
  return new NextRequest('https://management.example.com/api/till/report-emails/send', {
    method: 'POST',
    headers: { 'x-api-key': 'secret', 'content-type': 'application/json' },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}

const sentOk = { success: true, messageId: 'msg-1', emailMessageId: 'row-1' }

beforeEach(() => {
  vi.clearAllMocks()
  state.keyRows = [TILL_KEY]
  state.logLookups = []
  state.logResult = { data: null, error: null }
  state.logThrows = false
  process.env.TILL_REPORT_EMAIL_MODE = 'live'
  process.env.CRON_ALERT_EMAIL = ALERT
  process.env.TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS =
    'owner@example.test,one@example.test,two@example.test,three@example.test,alerts@example.test'
  sendEmailMock.mockResolvedValue(sentOk)
})

afterEach(() => {
  delete process.env.TILL_REPORT_EMAIL_MODE
  delete process.env.CRON_ALERT_EMAIL
  delete process.env.TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS
})

function loggedText(): string {
  const calls = [
    ...vi.mocked(logger.error).mock.calls,
    ...vi.mocked(logger.info).mock.calls,
    ...vi.mocked(logger.warn).mock.calls,
  ]
  return JSON.stringify(calls, (_key, value) => (value instanceof Error ? value.message : value))
}

describe('the guard', () => {
  it('refuses a request with no valid key', async () => {
    state.keyRows = []
    expect((await POST(request())).status).toBe(401)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses a key holding only the wildcard', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['*'] }]
    expect((await POST(request())).status).toBe(403)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses a key holding another till scope only', async () => {
    state.keyRows = [{ ...TILL_KEY, permissions: ['write:till_alerts', 'write:till_purchase_orders', 'till:foh'] }]
    expect((await POST(request())).status).toBe(403)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('validation', () => {
  it('answers 400 for bad JSON without sending', async () => {
    const response = await POST(request('{not json'))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('answers 400 for a bad body, names the field, and never echoes the body', async () => {
    const response = await POST(request(body({ subject: 'Secret subject\nline two', html: '<p>SECRET-HTML</p>' })))
    expect(response.status).toBe(400)
    const text = await response.text()
    expect(text).toContain('VALIDATION_ERROR')
    expect(text).toContain('subject')
    expect(text).not.toContain('Secret subject')
    expect(text).not.toContain('SECRET-HTML')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('the switch', () => {
  it('off answers 409 REPORT_EMAIL_OFF and sends nothing', async () => {
    process.env.TILL_REPORT_EMAIL_MODE = 'off'
    const response = await POST(request())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'REPORT_EMAIL_OFF' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('unset is off', async () => {
    delete process.env.TILL_REPORT_EMAIL_MODE
    expect((await POST(request())).status).toBe(409)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('test sends once to the alert address only, with the TEST: subject, whatever the till listed', async () => {
    process.env.TILL_REPORT_EMAIL_MODE = 'test'
    const response = await POST(request(body({ to: ['a@example.test', 'b@example.test'] })))
    expect(response.status).toBe(200)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const options = sendEmailMock.mock.calls[0][0]
    expect(options.to).toBe('alerts@example.test')
    expect(options.cc).toBeUndefined()
    expect(options.subject).toBe('TEST: Cash-up for Thursday 14 January 2027')
    await expect(response.json()).resolves.toMatchObject({ data: { mode: 'test', recipients: 1, replayed: false } })
  })

  it('live with no recipients sends to the alert address', async () => {
    const response = await POST(request(body({ to: [] })))
    expect(response.status).toBe(200)
    const options = sendEmailMock.mock.calls[0][0]
    expect(options.to).toBe('alerts@example.test')
    expect(options.subject).toBe('Cash-up for Thursday 14 January 2027')
  })

  it('live refuses the whole send when one address is not on the allow-list, and logs the refusal', async () => {
    const response = await POST(request(body({ to: ['owner@example.test', 'stranger@elsewhere.test'] })))
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'REPORT_EMAIL_RECIPIENT_NOT_ALLOWED' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(state.logLookups).toHaveLength(0)
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      'Till report email refused: a recipient is not on the allow-list',
      expect.objectContaining({
        metadata: expect.objectContaining({ envVar: 'TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS', refused: 1, mode: 'live' }),
      })
    )
    expect(loggedText()).not.toContain('stranger@elsewhere.test')
  })

  it('live refuses everything when the allow-list is unset', async () => {
    delete process.env.TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS
    const response = await POST(request())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'REPORT_EMAIL_RECIPIENT_NOT_ALLOWED' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('live with no recipients refuses when the alert address is not on the allow-list', async () => {
    process.env.TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS = 'owner@example.test'
    const response = await POST(request(body({ to: [] })))
    expect(response.status).toBe(409)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('test mode sends to the alert address without needing the allow-list', async () => {
    process.env.TILL_REPORT_EMAIL_MODE = 'test'
    delete process.env.TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(sendEmailMock.mock.calls[0][0].to).toBe('alerts@example.test')
  })

  it('live with three recipients: to is the first, cc the other two, one send', async () => {
    const response = await POST(request(body({ to: ['one@example.test', 'two@example.test', 'three@example.test'] })))
    expect(response.status).toBe(200)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const options = sendEmailMock.mock.calls[0][0]
    expect(options.to).toBe('one@example.test')
    expect(options.cc).toEqual(['two@example.test', 'three@example.test'])
    expect(options.commType).toBe('till_report')
    expect(options.html).toBe('<p>Takings were 1,234.56</p>')
    expect(options.text).toBe('Takings were 1,234.56')
    expect(options.attachments).toBeUndefined()
    expect(options.customerId).toBeUndefined()
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      data: { message_id: 'msg-1', email_message_id: 'row-1', mode: 'live', recipients: 3, replayed: false },
    })
  })

  it('refuses with 503 when the alert address is needed and missing', async () => {
    delete process.env.CRON_ALERT_EMAIL
    const response = await POST(request(body({ to: [] })))
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'REPORT_EMAIL_NOT_CONFIGURED' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('writes the log metadata without an address, the subject or the body', async () => {
    await POST(request(body({ to: ['owner@example.test', 'two@example.test'] })))
    const options = sendEmailMock.mock.calls[0][0]
    expect(options.metadata).toMatchObject({ idempotency_key: 'cashup:2027-01-14:1', kind: 'cashup', period: '2027-01-14', mode: 'live' })
    expect(JSON.stringify(options.metadata)).not.toMatch(/@|Takings|Cash-up/)
  })
})

describe('de-duplication', () => {
  it('a repeat key with an earlier sent row answers 200 replayed and sends nothing', async () => {
    state.logResult = { data: { id: 'row-0', resend_message_id: 'msg-0', metadata: { mode: 'live', recipients: 2 } }, error: null }
    const response = await POST(request())
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      data: { message_id: 'msg-0', email_message_id: 'row-0', mode: 'live', recipients: 2, replayed: true },
    })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('looks only at till_report rows with this key and mode that did not fail, in the last 14 days', async () => {
    await POST(request())
    expect(state.logLookups).toHaveLength(1)
    const filters = Object.fromEntries(state.logLookups[0])
    expect(filters['eq:comm_type']).toBe('till_report')
    expect(filters['eq:metadata->>idempotency_key']).toBe('cashup:2027-01-14:1')
    expect(filters['eq:metadata->>mode']).toBe('live')
    expect(filters['neq:status']).toBe('failed')
    const since = Date.parse(String(filters['gte:created_at']))
    const fourteenDays = 14 * 24 * 60 * 60 * 1000
    expect(Math.abs(Date.now() - since - fourteenDays)).toBeLessThan(60_000)
  })

  it('sends when the earlier row was a failure (the lookup excludes it, so it finds nothing)', async () => {
    state.logResult = { data: null, error: null }
    expect((await POST(request())).status).toBe(200)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
  })

  it('refuses and sends nothing when the repeat check errors', async () => {
    state.logResult = { data: null, error: { message: 'boom' } }
    const response = await POST(request())
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'REPORT_EMAIL_FAILED' } })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses and sends nothing when the repeat check throws', async () => {
    state.logThrows = true
    expect((await POST(request())).status).toBe(502)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('what sendEmail says', () => {
  it.each([
    [{ success: false, uncertain: true, error: 'timed out' }, 409, 'REPORT_EMAIL_UNCERTAIN'],
    [{ success: false, code: 'recipient_suppressed' }, 409, 'REPORT_EMAIL_REFUSED'],
    [{ success: false, code: 'recipient_rejected' }, 409, 'REPORT_EMAIL_REFUSED'],
    [{ success: false, code: 'email_suspended' }, 503, 'REPORT_EMAIL_UNAVAILABLE'],
    [{ success: false, code: 'email_not_configured' }, 503, 'REPORT_EMAIL_UNAVAILABLE'],
    [{ success: false, code: 'email_sign_in_failed' }, 503, 'REPORT_EMAIL_UNAVAILABLE'],
    [{ success: false, error: 'provider said no' }, 502, 'REPORT_EMAIL_FAILED'],
  ])('%j answers %i %s', async (result, status, code) => {
    sendEmailMock.mockResolvedValue(result)
    const response = await POST(request())
    expect(response.status).toBe(status)
    const json = await response.json()
    expect(json).toMatchObject({ success: false, error: { code } })
    expect(JSON.stringify(json)).not.toMatch(/provider said no|owner@example\.test/)
  })

  // LA18, A6: sendEmail throws after the provider may have sent (the required log row failing). A
  // plain failure would let the till retry and send twice, so it answers "it may have been sent".
  it('answers 409 REPORT_EMAIL_UNCERTAIN with nothing personal when sendEmail throws', async () => {
    sendEmailMock.mockRejectedValue(new Error('boom for owner@example.test'))
    const response = await POST(request())
    expect(response.status).toBe(409)
    const text = await response.text()
    expect(text).toContain('REPORT_EMAIL_UNCERTAIN')
    expect(text).not.toMatch(/owner@example\.test|boom/)
  })

  it('asks sendEmail to refuse a send it cannot log (requireLog)', async () => {
    await POST(request())
    expect(sendEmailMock.mock.calls[0][0].requireLog).toBe(true)
  })

  it('answers 409 REPORT_EMAIL_UNCERTAIN when the provider took it but no log row was written', async () => {
    sendEmailMock.mockResolvedValue({ success: true, messageId: 'msg-1', emailMessageId: null })
    const response = await POST(request())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'REPORT_EMAIL_UNCERTAIN' } })
  })

  it('answers 409 REPORT_EMAIL_UNCERTAIN when the log failed after the provider gave a message id', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'Email sent state could not be logged', messageId: 'msg-1', emailMessageId: null })
    const response = await POST(request())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'REPORT_EMAIL_UNCERTAIN' } })
  })

  // Microsoft Graph gives no message id, so this is how sendEmail now reports a Graph send whose
  // log failed (LA18). The till must not get a 502 it would retry.
  it('answers 409 REPORT_EMAIL_UNCERTAIN for a Graph send that could not be logged (no message id)', async () => {
    sendEmailMock.mockResolvedValue({ success: false, uncertain: true, error: 'Email sent state could not be logged', emailMessageId: null })
    const response = await POST(request())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ success: false, error: { code: 'REPORT_EMAIL_UNCERTAIN' } })
  })
})

describe('the logs', () => {
  it('never hold an address, the subject or the HTML, on success, failure or a throw', async () => {
    await POST(request(body({ to: ['owner@example.test', 'two@example.test'] })))
    sendEmailMock.mockResolvedValue({ success: false, code: 'recipient_rejected', error: 'bad owner@example.test' })
    await POST(request(body({ idempotency_key: 'cashup:2027-01-14:2' })))
    sendEmailMock.mockRejectedValue(new Error('x'))
    await POST(request(body({ idempotency_key: 'cashup:2027-01-14:3' })))
    state.logThrows = true
    await POST(request(body({ idempotency_key: 'cashup:2027-01-14:4' })))
    const text = loggedText()
    expect(text.length).toBeGreaterThan(20)
    expect(text).not.toMatch(/@example\.test|alerts@|Cash-up for|Takings/i)
  })
})
