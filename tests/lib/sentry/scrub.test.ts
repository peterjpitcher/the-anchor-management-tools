import { describe, expect, it } from 'vitest'
import type { ErrorEvent } from '@sentry/nextjs'
import {
  scrubBreadcrumb,
  scrubEvent,
  scrubQueryString,
  scrubRecord,
  scrubText,
  scrubUrl,
} from '@/lib/sentry/scrub'

describe('scrubText', () => {
  it('redacts email addresses', () => {
    expect(scrubText('Failed for jane.doe+test@example.co.uk today')).toBe('Failed for [email] today')
  })

  it.each([
    '07700 900123',
    '07700900123',
    '+447700900123',
    '+44 7700 900123',
    '+44 (0) 7700 900123',
    '01753 682707',
    '+14155550123',
  ])('redacts the phone number %s', (phone) => {
    expect(scrubText(`SMS to ${phone} failed`)).toBe('SMS to [phone] failed')
  })

  it('redacts signed tokens in links inside free text, such as an SMS body', () => {
    const token = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY'
    const body = `Manage your booking: https://management.orangejelly.co.uk/g/${token}/manage-booking?t=${token} thanks`
    const scrubbed = scrubText(body)
    expect(scrubbed).not.toContain(token)
    expect(scrubbed).toContain('https://management.orangejelly.co.uk/g/:token/manage-booking')
  })

  it('leaves identifiers and timestamps alone', () => {
    const text = 'booking 3f2b8c1e-0123-4567-89ab-0123456789ab at 1765500000000 on 2026-12-12'
    expect(scrubText(text)).toBe(text)
  })
})

describe('scrubUrl and scrubQueryString', () => {
  it('redacts token-like path segments but keeps UUIDs and plain segments', () => {
    const url = 'https://management.orangejelly.co.uk/sign/abcdefghijklmnopqrstuvwxyz123456.sig/3f2b8c1e-0123-4567-89ab-0123456789ab'
    expect(scrubUrl(url)).toBe(
      'https://management.orangejelly.co.uk/sign/:token/3f2b8c1e-0123-4567-89ab-0123456789ab',
    )
  })

  it('redacts token-like query values and drops the hash', () => {
    const out = scrubUrl('/pay?token=abc&week=2026-12-07&ref=AAAAAAAAAAAAAAAAAAAAAAAA#secret')
    expect(out).toBe('/pay?token=%5Bredacted%5D&week=2026-12-07&ref=%5Bredacted%5D')
  })

  it('redacts emails in query values', () => {
    expect(scrubQueryString('?q=a@b.com&page=2')).toBe('q=%5Bemail%5D&page=2')
  })
})

describe('scrubRecord', () => {
  it('drops sensitive keys and redacts nested strings without mutating the input', () => {
    const input = {
      customerEmail: 'a@b.com',
      phone: '07700 900123',
      first_name: 'Jane',
      bookingId: 'abc',
      note: 'ring 07700 900123',
      nested: { apiKey: 'x', ok: 1, list: ['c@d.com'] },
    }
    const out = scrubRecord(input)
    expect(out).toEqual({
      customerEmail: '[redacted]',
      phone: '[redacted]',
      first_name: '[redacted]',
      bookingId: 'abc',
      note: '[redacted]',
      nested: { apiKey: '[redacted]', ok: 1, list: ['[email]'] },
    })
    expect(input.nested.apiKey).toBe('x')
  })
})

describe('scrubBreadcrumb', () => {
  it('drops console breadcrumbs', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'a@b.com' })).toBeNull()
  })

  it('scrubs the message and urls of other breadcrumbs', () => {
    const out = scrubBreadcrumb({
      category: 'fetch',
      message: 'GET a@b.com',
      data: { url: '/g/abcdefghijklmnopqrstuvwxyz?token=zzz', status_code: 200 },
    })
    expect(out?.message).toBe('GET [email]')
    expect(out?.data).toEqual({ url: '/g/:token?token=%5Bredacted%5D', status_code: 200 })
  })
})

describe('scrubEvent', () => {
  const event: ErrorEvent = {
    type: undefined,
    message: 'Could not text 07700 900123',
    request: {
      url: 'https://x.test/api/thing?token=secretsecretsecretsecret',
      cookies: { session: 'abc' },
      data: { email: 'a@b.com' },
      query_string: 'token=abc&page=1',
      headers: {
        Authorization: 'Bearer abc',
        cookie: 'a=b',
        'user-agent': 'Mozilla',
      },
    },
    exception: { values: [{ type: 'Error', value: 'Bad address jane@example.com' }] },
    extra: { email: 'jane@example.com', detail: 'call +447700900123' },
    contexts: { custom: { phone: '07700900123', fine: 'yes' } },
    breadcrumbs: [{ category: 'console', message: 'x' }, { category: 'ui.click', message: 'a@b.com' }],
    user: { id: 'user-1', email: 'jane@example.com', username: 'jane', ip_address: '1.2.3.4' },
  }

  it('removes cookies, auth headers and request bodies', () => {
    const out = scrubEvent(event)
    expect(out.request?.cookies).toBeUndefined()
    expect(out.request?.data).toBeUndefined()
    expect(out.request?.headers).toEqual({ 'user-agent': 'Mozilla' })
    expect(out.request?.url).toBe('https://x.test/api/thing?token=%5Bredacted%5D')
    expect(out.request?.query_string).toBe('token=%5Bredacted%5D&page=1')
  })

  it('redacts messages, exception values, extra, contexts and breadcrumbs', () => {
    const out = scrubEvent(event)
    expect(out.message).toBe('Could not text [phone]')
    expect(out.exception?.values?.[0]?.value).toBe('Bad address [email]')
    expect(out.extra).toEqual({ email: '[redacted]', detail: 'call [phone]' })
    expect(out.contexts).toEqual({ custom: { phone: '[redacted]', fine: 'yes' } })
    expect(out.breadcrumbs).toEqual([{ category: 'ui.click', message: '[email]' }])
  })

  it('keeps only the user id', () => {
    expect(scrubEvent(event).user).toEqual({ id: 'user-1' })
    expect(scrubEvent({ ...event, user: { email: 'a@b.com' } }).user).toBeUndefined()
  })

  it('does not mutate the original event', () => {
    scrubEvent(event)
    expect(event.request?.cookies).toEqual({ session: 'abc' })
    expect(event.user?.email).toBe('jane@example.com')
  })

  const TOKEN = 'Zk3fixtureTokenThatIsFortyThreeCharacters-_'
  const ADDRESS = '203.0.113.7'

  it('never sends the visitor internet address, whatever it is called', () => {
    const out = scrubEvent({
      ...event,
      request: {
        url: 'https://x.test/',
        env: { REMOTE_ADDR: ADDRESS },
        headers: {
          'x-forwarded-for': ADDRESS,
          'X-Real-IP': ADDRESS,
          'x-vercel-forwarded-for': ADDRESS,
          'x-vercel-proxied-for': ADDRESS,
          forwarded: `for=${ADDRESS}`,
          'cf-connecting-ip': ADDRESS,
          'x-vercel-ip-city': 'Staines',
          'user-agent': 'Mozilla',
        },
      },
      extra: { ip: ADDRESS, ipAddress: ADDRESS, client_ip: ADDRESS, remoteAddr: ADDRESS, zip: 'kept', description: 'kept' },
      user: { id: 'user-1', ip_address: ADDRESS, geo: { city: 'Staines' } },
    })
    expect(JSON.stringify(out)).not.toContain(ADDRESS)
    expect(JSON.stringify(out)).not.toContain('Staines')
    expect(out.extra).toMatchObject({ zip: 'kept', description: 'kept' })
  })

  it('redacts a guest link token in the contexts, headers and stack frames Next.js fills in', () => {
    const chunk = 'https://x.test/_next/static/chunks/a-long-built-file-name-0123456789abcdef.js'
    const out = scrubEvent({
      ...event,
      request: {
        url: `https://x.test/g/${TOKEN}/card`,
        headers: { 'next-url': `/g/${TOKEN}/card`, referer: `https://x.test/g/${TOKEN}` },
      },
      contexts: { nextjs: { request_path: `/g/${TOKEN}/card`, route_path: '/g/[token]/card' } },
      exception: {
        values: [{ type: 'Error', value: 'x', stacktrace: { frames: [{ filename: `https://x.test/g/${TOKEN}` }, { filename: chunk }] } }],
      },
    })
    expect(JSON.stringify(out)).not.toContain(TOKEN)
    expect(out.contexts?.nextjs).toEqual({ request_path: '/g/:token/card', route_path: '/g/[token]/card' })
    expect(out.exception?.values?.[0]?.stacktrace?.frames?.[1]?.filename).toBe(chunk)
  })
})

describe('refused rows and quoted values in text', () => {
  it.each([
    ['new row violates check constraint "x" Failing row contains (b-1, Line one\nnut allergy, 4)', 'Failing row contains ([redacted])'],
    ['duplicate key value violates unique constraint "y" Key (notes)=(nut allergy) already exists.', 'Key ([redacted]) already exists'],
    ['invalid input syntax for type uuid: "nut allergy"', 'type uuid: "[redacted]"'],
    [`Unexpected token 'n', "nut allergy"... is not valid JSON`, `"[redacted]"... is not valid JSON`],
  ])('removes what the database or parser quoted: %#', (text, kept) => {
    const out = scrubText(text)
    expect(out).toContain(kept)
    expect(out).not.toContain('allergy')
  })
})

