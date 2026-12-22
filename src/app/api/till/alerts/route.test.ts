// POST /api/till/alerts (OJ-EPOS). The real key guard and the real idempotency helpers run behind
// one fake admin client; the email, the text and the logger are stand-ins. Nothing here reaches a
// database, an inbox or a phone.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

import {
  TILL_ALERT_CHECKS,
  TILL_ALERT_SMS_DAILY_CAP,
  buildTillAlertText,
} from '@/lib/ops-alerts/till-alert'

// A number from Ofcom's reserved drama range. It can never belong to anyone.
const ALERT_NUMBER = '+447700900123'
const TILL_KEY = 'anch_test_till_key'
const WILDCARD_KEY = 'anch_test_wildcard_key'
const WEBSITE_KEY = 'anch_test_website_key'

type KeyRow = {
  id: string
  name: string
  permissions: string[]
  rate_limit: number
  is_active: boolean
  expires_at: null
}

type IdemRow = { key: string; request_hash: string; response: unknown; expires_at: string }

const state = vi.hoisted(() => ({
  headers: new Headers(),
  keysByHash: new Map<string, unknown>(),
  idem: new Map<string, unknown>(),
  idemInsertError: null as unknown,
  deletes: [] as string[],
  sendSMS: vi.fn(),
  reportPaymentAlert: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => state.headers) }))
vi.mock('@/lib/twilio', () => ({ sendSMS: state.sendSMS }))
vi.mock('@/lib/cron/alerting', () => ({ reportPaymentAlert: state.reportPaymentAlert }))
vi.mock('@/lib/logger', () => ({
  logger: { error: state.logError, warn: state.logWarn, info: vi.fn() },
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: (table: string) => {
      if (table === 'api_keys') {
        return {
          select: () => ({
            eq: (_column: string, keyHash: string) => ({
              eq: async () => {
                const row = state.keysByHash.get(keyHash)
                return { data: row ? [row] : [], error: null }
              },
            }),
          }),
          update: () => ({
            eq: () => ({
              select: () => ({ maybeSingle: async () => ({ data: { id: 'key' }, error: null }) }),
            }),
          }),
        }
      }
      if (table === 'api_usage') {
        return {
          select: () => ({ eq: () => ({ gte: async () => ({ count: 0, error: null }) }) }),
          insert: async () => ({ error: null }),
        }
      }
      if (table === 'idempotency_keys') {
        return {
          insert: async (row: IdemRow) => {
            if (state.idemInsertError) return { error: state.idemInsertError }
            if (state.idem.has(row.key)) return { error: { code: '23505' } }
            state.idem.set(row.key, row)
            return { error: null }
          },
          select: () => ({
            eq: (_column: string, key: string) => ({
              maybeSingle: async () => ({ data: state.idem.get(key) ?? null, error: null }),
            }),
          }),
          upsert: async (row: IdemRow) => {
            state.idem.set(row.key, row)
            return { error: null }
          },
          delete: () => ({
            eq: (_c1: string, key: string) => ({
              eq: async () => {
                state.deletes.push(key)
                state.idem.delete(key)
                return { error: null }
              },
            }),
          }),
        }
      }
      throw new Error(`Unexpected table in test: ${table}`)
    },
  })),
}))

import { POST } from './route'
import { hashApiKey } from '@/lib/api/auth'

function keyRow(id: string, permissions: string[]): KeyRow {
  return { id, name: id, permissions, rate_limit: 1000, is_active: true, expires_at: null }
}

let keyCounter = 0

function makeRequest(
  body: unknown,
  options: { key?: string | null; idempotencyKey?: string | null } = {}
): NextRequest {
  const key = options.key === undefined ? TILL_KEY : options.key
  const idempotencyKey = options.idempotencyKey === undefined ? `alert-key-${++keyCounter}` : options.idempotencyKey
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers['X-API-Key'] = key
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  state.headers = new Headers(headers)
  return new NextRequest('http://localhost/api/till/alerts', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const RAISED_AT = '2027-02-15T12:00:00.000Z'
const RELAY_RAISED = { check: 'relay_silent', state: 'raised', minutes: 7, date: null, raised_at: RAISED_AT } as const
const TABLES_RAISED = { check: 'sync_tables', state: 'raised', minutes: 45, date: null, raised_at: RAISED_AT } as const
const REFUSED_CLEARED = {
  check: 'cashup_refused',
  state: 'cleared',
  minutes: 90,
  date: '2027-02-14',
  raised_at: RAISED_AT,
} as const

// The limiter counts in this instance's memory when Upstash is not configured. Each test starts on
// a day of its own so no test inherits another's count.
const FIRST_DAY = Date.UTC(2027, 1, 15, 12, 0, 0)
const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
let testIndex = 0
const ORIGINAL_ENV = process.env

beforeEach(async () => {
  testIndex += 1
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(FIRST_DAY + testIndex * 3 * DAY_MS))

  process.env = {
    ...ORIGINAL_ENV,
    OPS_ALERT_SMS_NUMBER: ALERT_NUMBER,
    CRON_ALERT_EMAIL: 'alerts@example.invalid',
  }
  delete process.env.UPSTASH_REDIS_REST_URL
  delete process.env.UPSTASH_REDIS_REST_TOKEN

  state.keysByHash.clear()
  state.keysByHash.set(await hashApiKey(TILL_KEY), keyRow('till', ['write:till_alerts', 'read:till_staff']))
  state.keysByHash.set(await hashApiKey(WILDCARD_KEY), keyRow('wildcard', ['*']))
  state.keysByHash.set(await hashApiKey(WEBSITE_KEY), keyRow('website', ['read:events', 'write:ops_alerts']))
  state.idem.clear()
  state.idemInsertError = null
  state.deletes = []

  state.logError.mockReset()
  state.logWarn.mockReset()
  state.sendSMS.mockReset()
  state.sendSMS.mockResolvedValue({ success: true, sid: 'SM-test', status: 'queued', messageId: null, customerId: null })
  state.reportPaymentAlert.mockReset()
  state.reportPaymentAlert.mockResolvedValue({ sent: true })
})

afterEach(() => {
  process.env = ORIGINAL_ENV
  vi.useRealTimers()
})

describe('who may call it', () => {
  it('refuses a key holding only the wildcard, and sends nothing', async () => {
    const res = await POST(makeRequest(RELAY_RAISED, { key: WILDCARD_KEY }))
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('FORBIDDEN')
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
    expect(state.sendSMS).not.toHaveBeenCalled()
    expect(state.idem.size).toBe(0)
  })

  it('refuses the website key and a request with no key', async () => {
    expect((await POST(makeRequest(RELAY_RAISED, { key: WEBSITE_KEY }))).status).toBe(403)
    expect((await POST(makeRequest(RELAY_RAISED, { key: null }))).status).toBe(401)
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
  })

  it('lets a key holding the scope by name through', async () => {
    expect((await POST(makeRequest(RELAY_RAISED))).status).toBe(202)
  })
})

describe('what the body may hold', () => {
  it('needs an Idempotency-Key', async () => {
    const res = await POST(makeRequest(RELAY_RAISED, { idempotencyKey: null }))
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown check', { ...RELAY_RAISED, check: 'door_open' }, 'check'],
    ['an unknown state', { ...RELAY_RAISED, state: 'resolved' }, 'state'],
    ['an extra field', { ...RELAY_RAISED, message: 'Please ring Alice Booker' }, 'body'],
    ['a date on a check that has none', { ...TABLES_RAISED, date: '2027-02-15' }, 'date'],
    ['no date on a cash-up check', { ...REFUSED_CLEARED, date: null }, 'date'],
    ['no date on day_not_closed', { ...REFUSED_CLEARED, check: 'day_not_closed', date: null }, 'date'],
    ['a date on online_capture_stuck', { ...TABLES_RAISED, check: 'online_capture_stuck', date: '2027-02-15' }, 'date'],
    ['a date that is not real', { ...REFUSED_CLEARED, date: '2027-02-30' }, 'date'],
    ['minutes below zero', { ...RELAY_RAISED, minutes: -1 }, 'minutes'],
    ['minutes with a fraction', { ...RELAY_RAISED, minutes: 1.5 }, 'minutes'],
    ['minutes over the cap', { ...RELAY_RAISED, minutes: 100001 }, 'minutes'],
    ['a raised_at with no offset', { ...RELAY_RAISED, raised_at: '2027-02-15T12:00:00' }, 'raised_at'],
    ['a missing raised_at', { check: 'relay_silent', state: 'raised', minutes: 1, date: null }, 'raised_at'],
  ])('refuses %s with field names and no value echoed', async (_label, body, field) => {
    const res = await POST(makeRequest(body))
    const json = await res.json()
    expect(res.status).toBe(400)
    expect(json.error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(json.error.details ?? json.error)).toContain(field)
    expect(JSON.stringify(json)).not.toMatch(/Alice Booker|door_open|resolved|2027-02-30/)
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
    expect(state.sendSMS).not.toHaveBeenCalled()
  })

  it('refuses a body that is not JSON', async () => {
    const res = await POST(makeRequest('check=relay_silent'))
    expect(res.status).toBe(400)
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
  })
})

describe('a good request', () => {
  it('relay_silent raised: one email tagged TILL ALERT, one text, sms sent', async () => {
    const res = await POST(makeRequest(RELAY_RAISED))
    const json = await res.json()

    expect(res.status).toBe(202)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(json).toEqual({
      success: true,
      data: { check: 'relay_silent', state: 'raised', email: 'sent', sms: 'sent' },
    })

    const text = buildTillAlertText('relay_silent', 'raised', 7, null)
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.reportPaymentAlert).toHaveBeenCalledWith({
      title: text,
      summary: text,
      context: { check: 'relay_silent', state: 'raised', minutes: 7, date: null, raised_at: RAISED_AT },
      subjectTag: 'TILL ALERT',
    })

    expect(state.sendSMS).toHaveBeenCalledTimes(1)
    const [to, sent, options] = state.sendSMS.mock.calls[0]
    expect(to).toBe(ALERT_NUMBER)
    expect(sent).toBe(text)
    expect(options.createCustomerIfMissing).toBe(false)
    expect(options.skipMessageLogging).toBe(true)
    expect(options.skipQuietHours).toBe(true)
    expect(options.metadata.template_key).toBe('till_alert')
    expect(options.metadata.source).toBe('till')
    expect(String(options.metadata.stage).startsWith('relay_silent:raised:')).toBe(true)
  })

  it('sync_tables raised: one email, no text, sms not_needed', async () => {
    const res = await POST(makeRequest(TABLES_RAISED))
    expect(res.status).toBe(202)
    expect((await res.json()).data).toEqual({ check: 'sync_tables', state: 'raised', email: 'sent', sms: 'not_needed' })
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.sendSMS).not.toHaveBeenCalled()
  })

  it('voucher_undo_waiting raised: one email, no text, sms not_needed', async () => {
    const res = await POST(
      makeRequest({ check: 'voucher_undo_waiting', state: 'raised', minutes: 10, date: null, raised_at: RAISED_AT })
    )
    expect(res.status).toBe(202)
    expect((await res.json()).data).toEqual({
      check: 'voucher_undo_waiting',
      state: 'raised',
      email: 'sent',
      sms: 'not_needed',
    })
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.sendSMS).not.toHaveBeenCalled()
  })

  it.each(['raised', 'cleared'] as const)('report_email_failed %s: one email, no text, sms not_needed', async (alertState) => {
    const res = await POST(
      makeRequest({ check: 'report_email_failed', state: alertState, minutes: 0, date: null, raised_at: RAISED_AT })
    )
    expect(res.status).toBe(202)
    expect((await res.json()).data).toEqual({
      check: 'report_email_failed',
      state: alertState,
      email: 'sent',
      sms: 'not_needed',
    })
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.sendSMS).not.toHaveBeenCalled()
  })

  it.each(['raised', 'cleared'] as const)('online_refund_needed %s: one email, no text, sms not_needed', async (alertState) => {
    const res = await POST(
      makeRequest({ check: 'online_refund_needed', state: alertState, minutes: 0, date: null, raised_at: RAISED_AT })
    )
    expect(res.status).toBe(202)
    expect((await res.json()).data).toEqual({
      check: 'online_refund_needed',
      state: alertState,
      email: 'sent',
      sms: 'not_needed',
    })
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.sendSMS).not.toHaveBeenCalled()
  })

  it.each(['raised', 'cleared'] as const)('day_not_closed %s: one dated email, no text, sms not_needed', async (alertState) => {
    const res = await POST(
      makeRequest({ check: 'day_not_closed', state: alertState, minutes: 0, date: '2027-02-14', raised_at: RAISED_AT })
    )
    expect(res.status).toBe(202)
    expect((await res.json()).data).toEqual({
      check: 'day_not_closed',
      state: alertState,
      email: 'sent',
      sms: 'not_needed',
    })
    const text = buildTillAlertText('day_not_closed', alertState, 0, '2027-02-14')
    expect(text).not.toMatch(/undefined|\{m\}|\{d\}/)
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.reportPaymentAlert.mock.calls[0][0].summary).toBe(text)
    expect(state.sendSMS).not.toHaveBeenCalled()
  })

  it.each(['raised', 'cleared'] as const)('online_capture_stuck %s: one email, no text, sms not_needed', async (alertState) => {
    const res = await POST(
      makeRequest({ check: 'online_capture_stuck', state: alertState, minutes: 15, date: null, raised_at: RAISED_AT })
    )
    expect(res.status).toBe(202)
    expect((await res.json()).data).toEqual({
      check: 'online_capture_stuck',
      state: alertState,
      email: 'sent',
      sms: 'not_needed',
    })
    const text = buildTillAlertText('online_capture_stuck', alertState, 15, null)
    expect(text).not.toMatch(/undefined|\{m\}|\{d\}/)
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.reportPaymentAlert.mock.calls[0][0].summary).toBe(text)
    expect(state.sendSMS).not.toHaveBeenCalled()
  })

  it('cashup_refused cleared: subject tag TILL ALERT CLEARED and one text', async () => {
    const res = await POST(makeRequest(REFUSED_CLEARED))
    expect(res.status).toBe(202)
    expect(state.reportPaymentAlert.mock.calls[0][0].subjectTag).toBe('TILL ALERT CLEARED')
    expect(state.reportPaymentAlert.mock.calls[0][0].context.date).toBe('2027-02-14')
    expect(state.sendSMS).toHaveBeenCalledTimes(1)
  })

  it.each(TILL_ALERT_CHECKS)('texts %s only when it is one of the two texted checks', async (check) => {
    const dated = check === 'cashup_waiting' || check === 'cashup_refused' || check === 'day_not_closed'
    const res = await POST(
      makeRequest({ check, state: 'raised', minutes: 3, date: dated ? '2027-02-14' : null, raised_at: RAISED_AT })
    )
    expect(res.status).toBe(202)
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.sendSMS).toHaveBeenCalledTimes(check === 'relay_silent' || check === 'cashup_refused' ? 1 : 0)
  })
})

describe('failures', () => {
  it('email fails: 502, no text attempted, the claim released', async () => {
    state.reportPaymentAlert.mockResolvedValue({ sent: false, reason: 'send_failed' })
    const request = makeRequest(RELAY_RAISED, { idempotencyKey: 'email-fails' })
    const res = await POST(request)

    expect(res.status).toBe(502)
    expect((await res.json()).error.code).toBe('EMAIL_SEND_FAILED')
    expect(state.sendSMS).not.toHaveBeenCalled()
    expect(state.deletes).toContain('email-fails')
    expect(state.idem.has('email-fails')).toBe(false)
    expect(state.logError).toHaveBeenCalled()
  })

  it('the till can retry after an email failure and the email then goes', async () => {
    state.reportPaymentAlert.mockResolvedValueOnce({ sent: false, reason: 'send_failed' })
    expect((await POST(makeRequest(TABLES_RAISED, { idempotencyKey: 'retry-me' }))).status).toBe(502)
    // Past the ten minute window: the failed attempt spent its slot, as the payment route does.
    vi.setSystemTime(Date.now() + 11 * MINUTE_MS)
    expect((await POST(makeRequest(TABLES_RAISED, { idempotencyKey: 'retry-me' }))).status).toBe(202)
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(2)
  })

  it('email sent, text fails: 202 with sms failed and an error logged', async () => {
    state.sendSMS.mockResolvedValue({ success: false, error: 'Twilio is down' })
    const res = await POST(makeRequest(RELAY_RAISED))
    expect(res.status).toBe(202)
    expect((await res.json()).data.sms).toBe('failed')
    expect(state.logError).toHaveBeenCalled()
  })

  it('email sent, sendSMS throws: 202 with sms failed and an error logged', async () => {
    state.sendSMS.mockRejectedValue(new Error('network'))
    const res = await POST(makeRequest(RELAY_RAISED))
    expect(res.status).toBe(202)
    expect((await res.json()).data).toMatchObject({ email: 'sent', sms: 'failed' })
    expect(state.logError).toHaveBeenCalled()
  })

  it('no alert number: email sent, sms failed, error logged', async () => {
    delete process.env.OPS_ALERT_SMS_NUMBER
    const res = await POST(makeRequest(RELAY_RAISED))
    expect(res.status).toBe(202)
    expect((await res.json()).data.sms).toBe('failed')
    expect(state.sendSMS).not.toHaveBeenCalled()
    expect(state.logError).toHaveBeenCalled()
  })

  it('CRON_ALERT_EMAIL unset: 503 ALERT_NOT_CONFIGURED, nothing sent, claim released', async () => {
    delete process.env.CRON_ALERT_EMAIL
    const res = await POST(makeRequest(RELAY_RAISED, { idempotencyKey: 'no-email' }))
    expect(res.status).toBe(503)
    expect((await res.json()).error.code).toBe('ALERT_NOT_CONFIGURED')
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
    expect(state.sendSMS).not.toHaveBeenCalled()
    expect(state.deletes).toContain('no-email')
    expect(state.logError).toHaveBeenCalled()
  })

  it('the idempotency table failing: 500 through the guard, nothing sent', async () => {
    state.idemInsertError = { code: 'XX000', message: 'database unavailable' }
    const res = await POST(makeRequest(RELAY_RAISED))
    expect(res.status).toBe(500)
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
    expect(state.sendSMS).not.toHaveBeenCalled()
  })
})

describe('the limits', () => {
  it('one message per check and state in ten minutes: 429 ALERT_WINDOW_LIMIT, claim released', async () => {
    expect((await POST(makeRequest(RELAY_RAISED))).status).toBe(202)

    const second = await POST(makeRequest({ ...RELAY_RAISED, minutes: 12 }, { idempotencyKey: 'second' }))
    const json = await second.json()
    expect(second.status).toBe(429)
    expect(json.error.code).toBe('ALERT_WINDOW_LIMIT')
    expect(Number(second.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.sendSMS).toHaveBeenCalledTimes(1)
    expect(state.deletes).toContain('second')

    // Another state and another check are not held back.
    expect((await POST(makeRequest({ ...RELAY_RAISED, state: 'cleared' }))).status).toBe(202)
    expect((await POST(makeRequest(TABLES_RAISED))).status).toBe(202)

    vi.setSystemTime(Date.now() + 11 * MINUTE_MS)
    expect((await POST(makeRequest(RELAY_RAISED, { idempotencyKey: 'second' }))).status).toBe(202)
  })

  it('the daily text cap: the email still goes and sms says capped', async () => {
    for (let i = 0; i < TILL_ALERT_SMS_DAILY_CAP; i += 1) {
      const res = await POST(makeRequest({ ...RELAY_RAISED, minutes: i }))
      expect((await res.json()).data.sms).toBe('sent')
      vi.setSystemTime(Date.now() + 11 * MINUTE_MS)
    }
    const over = await POST(makeRequest(RELAY_RAISED))
    expect(over.status).toBe(202)
    expect((await over.json()).data).toEqual({ check: 'relay_silent', state: 'raised', email: 'sent', sms: 'capped' })
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(TILL_ALERT_SMS_DAILY_CAP + 1)
    expect(state.sendSMS).toHaveBeenCalledTimes(TILL_ALERT_SMS_DAILY_CAP)
  })
})

describe('idempotency', () => {
  it('a replayed key returns the stored answer and sends nothing again', async () => {
    const first = await POST(makeRequest(RELAY_RAISED, { idempotencyKey: 'same-key' }))
    const firstJson = await first.json()
    expect(first.status).toBe(202)

    const replay = await POST(makeRequest(RELAY_RAISED, { idempotencyKey: 'same-key' }))
    expect(replay.status).toBe(202)
    expect(await replay.json()).toEqual(firstJson)
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
    expect(state.sendSMS).toHaveBeenCalledTimes(1)
  })

  it('a key reused with another body gets 409 IDEMPOTENCY_KEY_CONFLICT', async () => {
    expect((await POST(makeRequest(RELAY_RAISED, { idempotencyKey: 'reused' }))).status).toBe(202)
    const res = await POST(makeRequest(TABLES_RAISED, { idempotencyKey: 'reused' }))
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('IDEMPOTENCY_KEY_CONFLICT')
    expect(state.reportPaymentAlert).toHaveBeenCalledTimes(1)
  })

  it('a key still being processed gets 409 IDEMPOTENCY_KEY_IN_PROGRESS', async () => {
    const { computeIdempotencyRequestHash } = await import('@/lib/api/idempotency')
    state.idem.set('busy', {
      key: 'busy',
      request_hash: computeIdempotencyRequestHash({ path: '/api/till/alerts', body: RELAY_RAISED }),
      response: { state: 'processing', claimed_at: new Date().toISOString() },
      expires_at: new Date(Date.now() + DAY_MS).toISOString(),
    })
    const res = await POST(makeRequest(RELAY_RAISED, { idempotencyKey: 'busy' }))
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS')
    expect(state.reportPaymentAlert).not.toHaveBeenCalled()
  })
})
