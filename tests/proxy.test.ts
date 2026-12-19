// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * The sign-in redirects in src/proxy.ts must carry both the cookies the Supabase client
 * wrote during getUser() and the post_login_redirect cookie. A dead stored session makes
 * @supabase/ssr clear the auth cookies through setAll; copying those by replacing the
 * redirect's Set-Cookie header dropped post_login_redirect, so a staff member who tapped an
 * emailed /portal/training link landed on /portal/shifts after signing in.
 *
 * The stored value must also be a path on this site and nothing a browser could read as another
 * site, because both the `redirectedFrom` parameter and the requested path come from whoever
 * wrote the link: `/\evil.example`, `/%5Cevil.example` (once decoded) and `/.//evil.example`
 * (once dot segments are removed) all become `//evil.example`.
 */

type CookieToSet = { name: string; value: string; options: Record<string, unknown> }

const mocks = vi.hoisted(() => ({
  getUserCalls: 0,
  user: null as { id: string } | null,
  cookiesWrittenByGetUser: [] as CookieToSet[],
}))

vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _url: string,
    _key: string,
    options: { cookies: { setAll: (cookies: CookieToSet[]) => void } },
  ) => ({
    auth: {
      getUser: async () => {
        mocks.getUserCalls += 1
        if (mocks.cookiesWrittenByGetUser.length > 0) {
          options.cookies.setAll(mocks.cookiesWrittenByGetUser)
        }
        return { data: { user: mocks.user }, error: mocks.user ? null : new Error('Auth session missing') }
      },
    },
  }),
}))

import { proxy } from '@/proxy'

const ORIGIN = 'https://management.orangejelly.co.uk'
const CLEAR = { path: '/', maxAge: 0, sameSite: 'lax' }

function request(path: string): NextRequest {
  return new NextRequest(`${ORIGIN}${path}`, {
    headers: { host: 'management.orangejelly.co.uk', cookie: 'sb-abc-auth-token=stale-session' },
  })
}

/**
 * The cookies as the browser receives them: parsed from the Set-Cookie lines on the wire, not
 * read back through response.cookies, which keeps its own copy and does not see a header that
 * was replaced directly.
 */
function sentCookies(response: Response): Map<string, { value: string; maxAge?: number }> {
  const sent = new Map<string, { value: string; maxAge?: number }>()
  for (const line of response.headers.getSetCookie()) {
    const [pair, ...attributes] = line.split(';').map((part) => part.trim())
    const separator = pair.indexOf('=')
    const maxAge = attributes.find((attribute) => attribute.toLowerCase().startsWith('max-age='))
    sent.set(pair.slice(0, separator), {
      value: decodeURIComponent(pair.slice(separator + 1)),
      ...(maxAge ? { maxAge: Number(maxAge.split('=')[1]) } : {}),
    })
  }
  return sent
}

beforeEach(() => {
  mocks.getUserCalls = 0
  mocks.user = null
  mocks.cookiesWrittenByGetUser = []
})

describe('proxy sign-in redirect cookies', () => {
  it('keeps the saved destination when the session check clears the auth cookies', async () => {
    mocks.cookiesWrittenByGetUser = [{ name: 'sb-abc-auth-token', value: '', options: CLEAR }]

    const response = await proxy(request('/portal/training'))

    expect(response.status).toBe(307)
    expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/auth/login')
    const sent = sentCookies(response)
    expect(sent.get('post_login_redirect')?.value).toBe('/portal/training')
    expect(sent.get('sb-abc-auth-token')).toEqual({ value: '', maxAge: 0 })
    // The cookie keeps the attributes the Supabase client gave it.
    const clearingLine = response.headers.getSetCookie().find((line) => line.startsWith('sb-abc-auth-token='))
    expect(clearingLine).toMatch(/Path=\//)
    expect(clearingLine).toMatch(/SameSite=lax/i)
  })

  it('sends each cookie on its own Set-Cookie line, not folded into one', async () => {
    mocks.cookiesWrittenByGetUser = [
      { name: 'sb-abc-auth-token.0', value: '', options: CLEAR },
      { name: 'sb-abc-auth-token.1', value: '', options: CLEAR },
    ]

    const response = await proxy(request('/portal/training'))

    const lines = response.headers.getSetCookie()
    expect(lines).toHaveLength(3)
    expect(lines.map((line) => line.split('=')[0]).sort()).toEqual([
      'post_login_redirect',
      'sb-abc-auth-token.0',
      'sb-abc-auth-token.1',
    ])
  })

  it('still saves the destination when the session check writes no cookies', async () => {
    const response = await proxy(request('/portal/training'))

    expect(response.status).toBe(307)
    expect(response.headers.getSetCookie()).toHaveLength(1)
    expect(sentCookies(response).get('post_login_redirect')?.value).toBe('/portal/training')
  })

  it('keeps the destination from a legacy redirectedFrom link when the session is cleared', async () => {
    mocks.cookiesWrittenByGetUser = [{ name: 'sb-abc-auth-token', value: '', options: CLEAR }]

    const response = await proxy(request('/auth/login?redirectedFrom=%2Fportal%2Ftraining'))

    expect(response.status).toBe(308)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/auth/login`)
    const sent = sentCookies(response)
    expect(sent.get('post_login_redirect')?.value).toBe('/portal/training')
    expect(sent.get('sb-abc-auth-token')).toEqual({ value: '', maxAge: 0 })
  })

  it('lets a signed-in request through with its refreshed session cookies', async () => {
    mocks.user = { id: 'user-1' }
    mocks.cookiesWrittenByGetUser = [{ name: 'sb-abc-auth-token', value: 'fresh-session', options: { path: '/' } }]

    const response = await proxy(request('/portal/training'))

    expect(response.headers.get('location')).toBeNull()
    const sent = sentCookies(response)
    expect(sent.get('sb-abc-auth-token')?.value).toBe('fresh-session')
    expect(sent.has('post_login_redirect')).toBe(false)
  })
})

/**
 * API routes do their own auth, so the proxy no longer spends a Supabase Auth call on them:
 * the screens that refresh themselves in the background made thousands a day. Pages keep the check.
 */
describe('proxy session check on API routes', () => {
  it.each(['/api/foh/schedule?date=2026-11-23', '/api/outstanding-counts', '/api'])(
    'makes no session check for %s and lets it through',
    async (path) => {
      mocks.user = { id: 'user-1' }

      const response = await proxy(request(path))

      expect(mocks.getUserCalls).toBe(0)
      expect(response.headers.get('location')).toBeNull()
      expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive, nosnippet')
    },
  )

  it('lets a signed-out API request through to the handler, which does its own auth', async () => {
    const response = await proxy(request('/api/foh/schedule'))

    expect(mocks.getUserCalls).toBe(0)
    expect(response.headers.get('location')).toBeNull()
  })

  it.each(['/apiary', '/api-keys', '/dashboard', '/table-bookings/foh'])(
    'still checks the session for %s and sends a signed-out visitor to sign in',
    async (path) => {
      const response = await proxy(request(path))

      expect(mocks.getUserCalls).toBe(1)
      expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/auth/login')
    },
  )

  it('still checks the session once for a signed-in page request', async () => {
    mocks.user = { id: 'user-1' }

    const response = await proxy(request('/table-bookings/foh'))

    expect(mocks.getUserCalls).toBe(1)
    expect(response.headers.get('location')).toBeNull()
  })
})

describe('proxy static files a signed-out signer needs', () => {
  it.each([
    '/pdfjs/cmaps/78-EUC-H.bcmap',
    '/pdfjs/standard_fonts/FoxitSans.pfb',
    '/pdfjs/standard_fonts/LiberationSans-Regular.ttf',
    '/fonts/signing/Allura-Regular.ttf',
  ])('lets a signed-out request for %s through without a sign-in redirect', async (path) => {
    const response = await proxy(request(path))

    expect(response.headers.get('location')).toBeNull()
    expect(response.status).not.toBe(307)
  })

  it.each([
    '/documents-to-sign',
    '/pdfjs',
    '/pdfjs/other/file.bcmap',
    '/pdfjs/cmaps/LICENSE',
    '/pdfjs/cmaps/nested/78-EUC-H.bcmap',
    '/pdfjs/standard_fonts/LICENSE_FOXIT',
    '/fonts/signing/Allura-Regular.ttf.html',
    '/fonts/other/Allura-Regular.ttf',
  ])('still sends a signed-out request for %s to sign in', async (path) => {
    const response = await proxy(request(path))

    expect(response.status).toBe(307)
    expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/auth/login')
  })
})

/** A deployment on another host, with no session cookie: nobody is signed in. */
const OTHER_ORIGIN = 'https://management.example'
const BACKSLASH = String.fromCharCode(92)
const CONTROL_CHARACTER = String.fromCharCode(1)

async function storedRedirect(url: string): Promise<string | undefined> {
  const response = await proxy(new NextRequest(url))
  return response.cookies.get('post_login_redirect')?.value
}

/** The cookie stored for `/auth/login?redirectedFrom=<value>`, with `value` arriving exactly as given. */
function storedFromParam(value: string): Promise<string | undefined> {
  return storedRedirect(`${OTHER_ORIGIN}/auth/login?redirectedFrom=${encodeURIComponent(value)}`)
}

describe('proxy login redirect cookie from redirectedFrom', () => {
  it.each([
    ['a backslash after the slash', `/${BACKSLASH}evil.example`],
    ['an encoded backslash', '/%5Cevil.example'],
    ['a lower-case encoded backslash', '/%5cevil.example'],
    ['a protocol-relative link', '//evil.example'],
    ['dot segments and a backslash', `/./${BACKSLASH}/evil.example`],
    ['dot segments that collapse to a protocol-relative link', '/.//evil.example'],
    ['an absolute link', 'https://evil.example'],
    ['a control character', `/${CONTROL_CHARACTER}/evil.example`],
    ['an auth route', '/auth/callback'],
  ])('refuses %s', async (_label, value) => {
    expect(await storedFromParam(value)).toBe('/dashboard')
  })

  it('keeps an ordinary path with its query', async () => {
    expect(await storedFromParam('/employees?x=1')).toBe('/employees?x=1')
  })
})

describe('proxy login redirect cookie from the requested path', () => {
  it.each([
    ['an encoded backslash', `${OTHER_ORIGIN}/%5Cevil.example`],
    ['encoded slashes', `${OTHER_ORIGIN}/%2F%2Fevil.example`],
  ])('refuses %s', async (_label, url) => {
    expect(await storedRedirect(url)).toBe('/dashboard')
  })

  it('keeps an ordinary path with its query', async () => {
    expect(await storedRedirect(`${OTHER_ORIGIN}/employees/123?tab=notes`)).toBe('/employees/123?tab=notes')
  })
})

/**
 * Public pages and files never read a staff session, so the proxy makes no Supabase Auth call for
 * them. Sign-in, password reset and onboarding read it, so they keep the check and its refresh.
 */
describe('proxy session check on public paths', () => {
  it.each(['/table-booking/abc', '/sign/token-1', '/invoice-portal/token-1', '/timeclock', '/g/token-1', '/error', '/logo.png'])(
    'makes no session check for %s',
    async (path) => {
      const response = await proxy(request(path))

      expect(mocks.getUserCalls).toBe(0)
      expect(response.headers.get('location')).toBeNull()
    },
  )

  it.each(['/auth/login', '/auth/reset', '/onboarding/success', '/'])('still checks the session for %s', async (path) => {
    await proxy(request(path))

    expect(mocks.getUserCalls).toBe(1)
  })

  it('refreshes the session cookies on the password reset page', async () => {
    mocks.user = { id: 'user-1' }
    mocks.cookiesWrittenByGetUser = [{ name: 'sb-abc-auth-token', value: 'fresh-session', options: { path: '/' } }]

    const response = await proxy(request('/auth/reset'))

    expect(sentCookies(response).get('sb-abc-auth-token')?.value).toBe('fresh-session')
  })
})

describe('proxy sign-in page for a signed-in visitor', () => {
  it('sends them on to the dashboard, keeping refreshed cookies', async () => {
    mocks.user = { id: 'user-1' }
    mocks.cookiesWrittenByGetUser = [{ name: 'sb-abc-auth-token', value: 'fresh-session', options: { path: '/' } }]

    const response = await proxy(request('/auth/login'))

    expect(response.status).toBe(307)
    expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/dashboard')
    expect(sentCookies(response).get('sb-abc-auth-token')?.value).toBe('fresh-session')
  })

  it('shows the form to a signed-out visitor', async () => {
    const response = await proxy(request('/auth/login'))

    expect(response.headers.get('location')).toBeNull()
  })
})

describe('proxy matcher', () => {
  // Next.js compiles the matcher with path-to-regexp; this is the same library and the same call.
  async function matches(path: string): Promise<boolean> {
    // @ts-expect-error -- Next.js ships its compiled copy without type declarations.
    const { pathToRegexp } = (await import('next/dist/compiled/path-to-regexp')) as {
      pathToRegexp: (pattern: string, keys: unknown[]) => RegExp
    }
    const { config } = await import('@/proxy')
    return config.matcher.some((pattern: string) => pathToRegexp(pattern, []).test(path))
  }

  it.each(['/logo.png', '/orange-jelly/logo-horizontal.PNG', '/icons/a.svg', '/photo.webp', '/favicon.ico', '/x.woff2', '/doc.pdf', '/chunk.js.map'])(
    'skips the static file %s',
    async (path) => {
      expect(await matches(path)).toBe(false)
    },
  )

  it.each(['/dashboard', '/', '/api/training/images/v1/photo.png', '/fonts/signing/Allura-Regular.ttf', '/pdfjs/cmaps/78-EUC-H.bcmap'])(
    'still runs for %s',
    async (path) => {
      expect(await matches(path)).toBe(true)
    },
  )
})
