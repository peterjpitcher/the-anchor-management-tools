// @vitest-environment node
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ stripe: vi.fn(), seen: [] as Array<{ passedOn: boolean; body: string; sig: string | null }> }))
vi.mock('@/app/api/webhooks/paypal/route', () => ({ POST: vi.fn() }))
vi.mock('@/app/api/webhooks/resend/route', () => ({ POST: vi.fn() }))
vi.mock('@/app/api/webhooks/twilio/route', () => ({ POST: vi.fn() }))
vi.mock('@/app/api/stripe/webhook/route', () => ({ POST: mocks.stripe }))

import { POST } from '@/app/api/handover/events/[provider]/route'
import { isPassedOnEvent } from '@/lib/handover/forwardedEvent'
import { handoverSignature } from '@/lib/handover/signature'
import { takeInvoiceNumber } from '@/lib/handover/invoiceNumbers'
import { withNewAppFigures } from '@/lib/handover/figures'

const SECRET = 's'.repeat(40)
const BODY = '{"id":"evt_1",  "spacing":"kept"}'
const PATH = '/api/handover/events/stripe'

function passedOn(options: { secret?: string; age?: number } = {}): NextRequest {
  const timestamp = String(Math.floor(Date.now() / 1000) - (options.age ?? 0))
  return new NextRequest(`https://example.com${PATH}`, {
    method: 'POST',
    body: BODY,
    headers: {
      'stripe-signature': 'original',
      'x-handover-timestamp': timestamp,
      'x-handover-signature': handoverSignature(options.secret ?? SECRET, timestamp, 'POST', PATH, BODY),
    },
  })
}

const send = (request: NextRequest, provider = 'stripe') => POST(request, { params: Promise.resolve({ provider }) })

beforeEach(() => {
  mocks.seen.length = 0
  mocks.stripe.mockImplementation(async (request: NextRequest) => {
    mocks.seen.push({ passedOn: isPassedOnEvent(), body: await request.text(), sig: request.headers.get('x-handover-signature') })
    return Response.json({ received: true })
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  mocks.stripe.mockReset()
})

describe('passed on events', () => {
  beforeEach(() => vi.stubEnv('HANDOVER_SHARED_SECRET', SECRET))

  it('is not there while the switch is off', async () => {
    expect((await send(passedOn())).status).toBe(404)
    expect(mocks.stripe).not.toHaveBeenCalled()
  })

  it('hands the untouched body to the provider handler, marked as checked', async () => {
    vi.stubEnv('HANDOVER_FORWARDED_EVENTS', 'true')
    expect((await send(passedOn())).status).toBe(200)
    expect(mocks.seen).toEqual([{ passedOn: true, body: BODY, sig: null }])
    expect(isPassedOnEvent()).toBe(false)
  })

  it('refuses a wrong secret, an old timestamp, no secret and an unknown provider', async () => {
    vi.stubEnv('HANDOVER_FORWARDED_EVENTS', 'true')
    expect((await send(passedOn({ secret: 'x'.repeat(40) }))).status).toBe(401)
    expect((await send(passedOn({ age: 3600 }))).status).toBe(401)
    expect((await send(passedOn(), 'constructor')).status).toBe(404)
    vi.stubEnv('HANDOVER_SHARED_SECRET', '')
    expect((await send(passedOn())).status).toBe(401)
    expect(mocks.stripe).not.toHaveBeenCalled()
  })
})

describe('invoice numbers from the new app', () => {
  beforeEach(() => {
    vi.stubEnv('HANDOVER_NEW_APP_URL', 'https://new.example.com')
    vi.stubEnv('HANDOVER_NEW_APP_KEY', 'test-key')
  })

  it('sends the idempotency key and returns the number', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: { invoiceNumber: 'INV-0ABCD' } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(takeInvoiceNumber('booking-1', 'key-1')).resolves.toBe('INV-0ABCD')
    expect(fetchMock.mock.calls[0][0]).toBe('https://new.example.com/api/v1/internal/invoice-numbers')
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ 'idempotency-key': 'key-1', authorization: 'Bearer test-key' })
  })

  it.each([
    ['unreachable', () => Promise.reject(new Error('down')), 'could not be reached'],
    ['refused', () => Promise.resolve(Response.json({ error: { message: 'Series is closed.' } }, { status: 422 })), 'Series is closed.'],
    ['empty', () => Promise.resolve(Response.json({ data: {} })), 'usable invoice number'],
  ])('throws a readable reason when the new app is %s', async (_case, respond, reason) => {
    vi.stubGlobal('fetch', vi.fn(respond))
    await expect(takeInvoiceNumber('booking-1', 'key-1')).rejects.toThrow(reason)
  })
})

describe('figures from the new app', () => {
  const own = { '2027-01-04': { salesTarget: 100, salesTargetSource: 'default' as const, salesTargetReason: null } }

  it('leaves this app\'s figures alone while the switch is off', async () => {
    await expect(withNewAppFigures(Object.keys(own), own)).resolves.toBe(own)
  })

  it('marks fed figures and shows a missing one as missing', async () => {
    vi.stubEnv('HANDOVER_FIGURES', 'true')
    vi.stubEnv('HANDOVER_NEW_APP_URL', 'https://new.example.com')
    vi.stubEnv('HANDOVER_NEW_APP_KEY', 'test-key')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      data: { days: [{ date: '2027-01-04', targetPence: 123400, takingsPence: null }] },
    })))
    await expect(withNewAppFigures(['2027-01-04', '2027-01-05'], own)).resolves.toEqual({
      '2027-01-04': { salesTarget: 1234, salesTargetSource: 'newApp', salesTargetReason: null },
      '2027-01-05': { salesTarget: null, salesTargetSource: 'missing', salesTargetReason: null },
    })
  })

  it('shows everything as missing when the feed fails, never this app\'s own copy', async () => {
    vi.stubEnv('HANDOVER_FIGURES', 'true')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(withNewAppFigures(Object.keys(own), own)).resolves.toEqual({
      '2027-01-04': { salesTarget: null, salesTargetSource: 'missing', salesTargetReason: null },
    })
  })
})
