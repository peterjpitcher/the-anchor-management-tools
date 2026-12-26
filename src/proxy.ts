import { type NextRequest, NextResponse } from 'next/server'
import { createServerClient, type CookieOptions } from '@supabase/ssr'
import { handoverRequestRefusal } from '@/lib/handover/requestGate'
import { isShortLinkHost, isShortLinkPath } from '@/lib/short-links/routing'
import { safeRedirectPath as sharedSafeRedirectPath } from '@/lib/portal/next-path'

const LOGIN_REDIRECT_COOKIE = 'post_login_redirect'
const ONBOARDING_TOKEN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000
const ONBOARDING_TOKEN_RATE_LIMIT_MAX = 60
const onboardingTokenRateLimitStore = new Map<string, { count: number; resetTime: number }>()

const PUBLIC_PATH_PREFIXES = [
  '/_next',     // Next.js internal
  '/static',    // Static files directory
  '/api',       // API routes (often public or handle their own auth)
  
  // Auth Routes
  '/auth',
  '/error',
  '/privacy',
  
  // Public Features
  '/booking-confirmation',
  '/booking-portal',
  '/booking-success',
  // Public invoice payment page. Authorisation is the HMAC-signed token in the
  // path (src/lib/invoices/invoice-token.ts), not a session; the route itself
  // 404s on a token it cannot verify. Scoped to its own prefix so the staff
  // /invoices pages stay protected.
  '/invoice-portal',
  '/feedback',
  '/table-booking',
  '/parking/guest',
  // Guests are redirected here by the PayPal return and retry handlers when a parking payment
  // fails (see src/lib/parking/public-links.ts). Without this they land on the staff login page.
  // The page does no database lookup: it renders static copy plus the booking id echoed from the
  // query string, so nothing is exposed by making it reachable.
  '/parking/payment-error',
  '/onboarding',
  '/recruitment/book', // Public candidate interview/trial slot picker (token-gated). Scoped to /book so staff /recruitment pages stay protected.
  '/timeclock',
  // Document signing. Authorisation is the one-time token in the path, stored only as a hash
  // (src/lib/signing/tokens.ts); an unknown token gets the same neutral page as a dead one.
  // Staff signing pages live under /portal/documents and /settings, never under this prefix.
  '/sign',
  // '/m' went with BK-129: nothing is served under it since the manager charge-approval page was
  // deleted on 10 August 2026, and an allowlisted prefix with no route is attack surface for free.
  '/g',
  '/r',
  // Retirement interstitial for legacy vip-club.uk short links. Anonymous customers reach
  // it by following an old link, so it cannot sit behind a session. It reads nothing but
  // the short link's own destination, which the link already exposes by redirecting there.
  '/legacy-link',
];

// The Anchor address guests are sent: l.the-anchor.pub, plus the apex and www, which only carry
// /l/<code> (vercel.json rewrites it to /api/redirect). vip-club.uk is the retired short-link
// domain and keeps its own handling, so it is deliberately not here.
function isAnchorGuestHost(hostname: string) {
  const host = hostname.split(':')[0]?.trim().toLowerCase() || ''
  return host === 'the-anchor.pub' || host.endsWith('.the-anchor.pub')
}

// The only paths served on that host: the guest pages (they call nothing outside /g from the
// browser), the redirector and the privacy page. Short codes are handled before this. Everything
// else, staff pages and every other /api route included, is a 404 there, not a login redirect.
// Known gap, unchanged by this guard: a bare single-segment path that looks like a short code
// (/rota, /mileage, /portal and the like) is let through as a short code, as it always was, and
// the page's own layout then sends a signed-out visitor to login. Nested staff paths do 404.
// /feedback (and its /api/feedback submit) is the review-request funnel: review texts send guests
// to https://l.the-anchor.pub/feedback (src/lib/events/review-link.ts), whose private-feedback
// form lives at /feedback/tell-us and posts to /api/feedback before landing on /feedback/thanks.
// /api/monitoring is the Sentry tunnel (next.config.mjs), so errors on guest pages reach Sentry.
const ANCHOR_GUEST_HOST_PREFIXES = ['/g', '/api/redirect', '/api/feedback', '/api/monitoring', '/feedback', '/_next', '/static', '/privacy']

function isAllowedOnAnchorGuestHost(pathname: string) {
  if (ANCHOR_GUEST_HOST_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return true
  }
  // Public files (logos, robots.txt). Never under /api: a route ending in .json is still a route.
  if (pathname === '/api' || pathname.startsWith('/api/')) return false
  const lower = pathname.toLowerCase()
  return PUBLIC_FILE_EXTENSIONS.some(ext => lower.endsWith(ext)) || isPublicStaticAsset(pathname)
}

const PUBLIC_FILE_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.svg', '.gif', '.webp', '.ico', '.json', '.xml', '.txt', '.css', '.js'
];

// Static files the signing page needs while the signer is signed out: the pdf.js character maps
// and standard fonts (which pdf.js fetches to draw a PDF) and the handwriting font for typed
// signatures. A path is public only when it sits under the folder AND ends in the listed
// extension, so nothing else under /pdfjs or /fonts opens by accident.
const PUBLIC_STATIC_ASSETS: ReadonlyArray<{ folder: string; extensions: readonly string[] }> = [
  { folder: '/pdfjs/cmaps/', extensions: ['.bcmap'] },
  { folder: '/pdfjs/standard_fonts/', extensions: ['.pfb', '.ttf'] },
  { folder: '/fonts/signing/', extensions: ['.ttf'] },
];

function isPublicStaticAsset(pathname: string) {
  const lower = pathname.toLowerCase();
  return PUBLIC_STATIC_ASSETS.some(
    ({ folder, extensions }) =>
      lower.startsWith(folder) &&
      !lower.slice(folder.length).includes('/') &&
      extensions.some(ext => lower.endsWith(ext))
  );
}

/**
 * Public paths that still need the session check: `/auth/*` (sign-in sends a signed-in visitor on,
 * and the password reset page reads the session the emailed link just created), `/onboarding`
 * (its success page reads the new account's session) and `/`, which only redirects.
 */
const PUBLIC_PATHS_NEEDING_SESSION = ['/auth', '/onboarding']

function needsSessionCheck(pathname: string) {
  if (pathname === '/') return true
  return PUBLIC_PATHS_NEEDING_SESSION.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

function isPublicPath(pathname: string) {
  if (pathname === '/') return true;

  // Check for specific public prefixes. Matching is segment-bounded (exact
  // match or prefix followed by '/') so e.g. '/feedback' does not also
  // whitelist '/feedback-inbox', and '/g' does not whitelist '/guest-preview'.
  if (PUBLIC_PATH_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return true;
  }

  // Check for file extensions (e.g., /logo.png)
  // This is safer than `pathname.includes('.')` which would expose `/user/john.doe`
  if (PUBLIC_FILE_EXTENSIONS.some(ext => pathname.toLowerCase().endsWith(ext))) {
    return true;
  }

  if (isPublicStaticAsset(pathname)) {
    return true;
  }

  return false;
}

/**
 * The path to store in the post-login redirect cookie, or `/dashboard` for anything a browser
 * could read as another site. The shared check (`safeRedirectPath` in src/lib/portal/next-path.ts)
 * looks at the value as written and once decoded, so an encoded backslash or slash
 * (`/%5Cevil.example`, `/%2F%2Fevil.example`) cannot turn into one later.
 */
function safeRedirectPath(path: string) {
  return sharedSafeRedirectPath(path, '/dashboard')
}

function sanitizeRedirectTarget(url: URL) {
  try {
    const decodedPath = decodeURIComponent(url.pathname).trim()
    const collapsedPath = decodedPath.replace(/\s+/g, '')
    const finalPath = collapsedPath.startsWith('/') ? collapsedPath : '/dashboard'
    const search = url.search ? url.search.replace(/\s+/g, '') : ''
    return safeRedirectPath(finalPath + search)
  } catch {
    return '/dashboard'
  }
}

function sanitizeRedirectFromParam(raw: string | null) {
  if (!raw) return '/dashboard'

  try {
    const trimmed = raw.trim().replace(/\s+/g, '')
    if (trimmed.toLowerCase().startsWith('/auth/')) return '/dashboard'
    return safeRedirectPath(trimmed)
  } catch {
    return '/dashboard'
  }
}

/**
 * Copies the cookies the Supabase client wrote during getUser() (a refreshed session, or the
 * clearing cookies for a dead one) onto a redirect, one cookie at a time, keeping what the
 * redirect already sets. Replacing the redirect's Set-Cookie header with the session's used to
 * drop post_login_redirect whenever the session was cleared, so an emailed deep link such as
 * /portal/training landed on the default page after sign-in, and it folded several cookies
 * into one header line.
 */
function copySessionCookies(from: NextResponse, to: NextResponse) {
  from.cookies.getAll().forEach((cookie) => to.cookies.set(cookie))
}

function applyNoIndexHeader(response: NextResponse) {
  response.headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet')
  return response
}

function getClientIp(request: NextRequest) {
  const forwardedFor = request.headers.get('x-forwarded-for')
  if (forwardedFor) {
    return forwardedFor.split(',')[0]?.trim() || 'unknown'
  }
  return request.headers.get('x-real-ip') || request.headers.get('cf-connecting-ip') || 'unknown'
}

function getOnboardingTokenFromPath(pathname: string) {
  const segments = pathname.split('/').filter(Boolean)
  if (segments[0] !== 'onboarding') return null
  const token = segments[1]
  if (!token || token === 'success') return null
  return token
}

function rateLimitHeaders(resetTime: number) {
  const retryAfter = Math.max(1, Math.ceil((resetTime - Date.now()) / 1000))
  return {
    'Retry-After': String(retryAfter),
    'X-RateLimit-Limit': String(ONBOARDING_TOKEN_RATE_LIMIT_MAX),
    'X-RateLimit-Remaining': '0',
    'X-RateLimit-Reset': new Date(resetTime).toISOString(),
  }
}

function applyOnboardingTokenRateLimit(request: NextRequest) {
  const token = getOnboardingTokenFromPath(request.nextUrl.pathname)
  if (!token) return null

  const now = Date.now()
  for (const [key, value] of onboardingTokenRateLimitStore.entries()) {
    if (value.resetTime <= now) {
      onboardingTokenRateLimitStore.delete(key)
    }
  }

  const key = `${token}:${getClientIp(request)}`
  const existing = onboardingTokenRateLimitStore.get(key)
  const current = existing && existing.resetTime > now
    ? { count: existing.count + 1, resetTime: existing.resetTime }
    : { count: 1, resetTime: now + ONBOARDING_TOKEN_RATE_LIMIT_WINDOW_MS }

  onboardingTokenRateLimitStore.set(key, current)
  if (current.count <= ONBOARDING_TOKEN_RATE_LIMIT_MAX) return null

  const headers = rateLimitHeaders(current.resetTime)
  if (request.method === 'GET' || request.method === 'HEAD') {
    const redirectUrl = request.nextUrl.clone()
    redirectUrl.pathname = '/error'
    redirectUrl.search = '?code=rate_limited'
    const response = NextResponse.redirect(redirectUrl, 303)
    for (const [header, value] of Object.entries(headers)) {
      response.headers.set(header, value)
    }
    return response
  }

  return NextResponse.json(
    { error: 'Too many invite-link requests. Please try again later.' },
    { status: 429, headers }
  )
}

export async function proxy(request: NextRequest) {
  // Writes and scheduled jobs of a module that has moved to the new app (SW-12). Nothing is
  // refused unless HANDOVER_READ_ONLY names it.
  const handedOver = handoverRequestRefusal(request.method, request.nextUrl.pathname)
  if (handedOver) {
    const { body, status } = handedOver
    return applyNoIndexHeader(
      typeof body === 'string' ? new NextResponse(body, { status }) : NextResponse.json(body, { status }),
    )
  }

  const hostname = request.headers.get('host') || ''
  if (isShortLinkHost(hostname) && isShortLinkPath(request.nextUrl.pathname)) {
    return NextResponse.next()
  }

  // On The Anchor's guest address, serve guest pages and the redirector and nothing else. Guest
  // pages are public (the token in the path is the credential), so no session check is needed.
  if (isAnchorGuestHost(hostname)) {
    if (isAllowedOnAnchorGuestHost(request.nextUrl.pathname)) {
      return applyNoIndexHeader(NextResponse.next())
    }
    return applyNoIndexHeader(new NextResponse('Not found', { status: 404 }))
  }

  const onboardingRateLimitResponse = applyOnboardingTokenRateLimit(request)
  if (onboardingRateLimitResponse) {
    return applyNoIndexHeader(onboardingRateLimitResponse)
  }

  // API routes are public here and every handler does its own auth (session, API key, cron
  // bearer, webhook signature or signed token), so the session check below protected nothing on
  // them. It did cost a Supabase Auth call for every signed-in request: the screens that refresh
  // themselves in the background (front of house, back of house, the menu counts) made thousands
  // of them a day, each followed by the handler's own check. A handler that reads the session
  // through the cookie client refreshes an expired token itself and writes the new cookies on its
  // own response, so nothing is lost by skipping it here. Page requests keep the check.
  const pathname = request.nextUrl.pathname
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return applyNoIndexHeader(NextResponse.next())
  }

  // Public pages and files (guest pages, token pages, logos) never read a staff session, so the
  // Supabase Auth call is skipped for them. Pages that do read it keep the check, so their session
  // cookies are still refreshed here.
  if (isPublicPath(pathname) && !needsSessionCheck(pathname)) {
    return applyNoIndexHeader(NextResponse.next())
  }

  // 1. Create an unmodified response
  let response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          cookiesToSet.forEach(({ name, value, options }) => {
            request.cookies.set(name, value)
          })
          response = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) => {
            response.cookies.set(name, value, options)
          })
        },
      },
    }
  )

  // 2. Refresh session if expired - required for Server Components
  const { data: { user } } = await supabase.auth.getUser()
  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD'

  // Normalize legacy login URLs with redirectedFrom query into a clean login URL
  if (
    isGetOrHead &&
    request.nextUrl.pathname === '/auth/login' &&
    request.nextUrl.searchParams.has('redirectedFrom')
  ) {
    const redirectedFrom = request.nextUrl.searchParams.get('redirectedFrom')
    const cleanLoginUrl = request.nextUrl.clone()
    cleanLoginUrl.search = ''

    const cleanupResponse = NextResponse.redirect(cleanLoginUrl, 308)
    if (redirectedFrom) {
      cleanupResponse.cookies.set(LOGIN_REDIRECT_COOKIE, sanitizeRedirectFromParam(redirectedFrom), {
        path: '/',
        maxAge: 60 * 15,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
      })
    }

    copySessionCookies(response, cleanupResponse)

    return applyNoIndexHeader(cleanupResponse)
  }

  // A signed-in visitor has no use for the sign-in form: send them on to the app. The dashboard
  // sends a portal-only user on to the portal.
  if (isGetOrHead && user && request.nextUrl.pathname === '/auth/login') {
    const dashboardUrl = request.nextUrl.clone()
    dashboardUrl.pathname = '/dashboard'
    dashboardUrl.search = ''
    const dashboardResponse = NextResponse.redirect(dashboardUrl)
    copySessionCookies(response, dashboardResponse)
    return applyNoIndexHeader(dashboardResponse)
  }

  // 3. Protect routes
  if (!isPublicPath(request.nextUrl.pathname) && !user) {
    const redirectUrl = request.nextUrl.clone()
    redirectUrl.pathname = '/auth/login'
    redirectUrl.search = ''

    // Redirect while maintaining the session
    const redirectResponse = NextResponse.redirect(redirectUrl)
    redirectResponse.cookies.set(LOGIN_REDIRECT_COOKIE, sanitizeRedirectTarget(request.nextUrl), {
      path: '/',
      maxAge: 60 * 15,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    })
    
    // IMPORTANT: Copy over the cookies from the response object to the redirect response
    // so that any session refresh that happened above is not lost.
    copySessionCookies(response, redirectResponse)

    return applyNoIndexHeader(redirectResponse)
  }

  return applyNoIndexHeader(response)
}

export const config = {
  // Image, font, PDF and source-map files never reach the proxy, so they cost no Supabase Auth
  // call. Not under /api (a route can end in `.png`), and not `.ttf`, `.bcmap` or `.pfb`, which the
  // proxy opens only inside the signing folders (PUBLIC_STATIC_ASSETS).
  matcher: ['/((?!_next/static|_next/image|favicon.ico|(?!api/).*\\.(?:png|jpe?g|gif|svg|webp|avif|ico|woff2?|pdf|map)$).*)'],
}
