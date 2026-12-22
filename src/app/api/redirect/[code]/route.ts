import { NextRequest, NextResponse } from 'next/server'
import { waitUntil } from '@vercel/functions'
import { logger } from '@/lib/logger'
import { isDistributedRateLimitExhausted, recordDistributedRateLimitHit } from '@/lib/distributed-rate-limit'
import { createAdminClient } from '@/lib/supabase/admin'
import { getGuestAppUrl } from '@/lib/env'
import { GUEST_CONTACT } from '@/lib/guest-contact'
import { GUEST } from '@/lib/brand/palette'
import { createTablePaymentToken, getTablePaymentPreviewByRawToken } from '@/lib/table-bookings/bookings'
import { parseTablePaymentLinkFromUrl } from '@/lib/table-bookings/payment-link'
import { clipShortLinkClickRow } from '@/lib/short-links/click-row'
import { shouldShowLegacyInterstitial } from '@/lib/short-links/legacy-report'
import {
  getCityFromHeaders,
  getCountryFromHeaders,
  getRegionFromHeaders,
  parseQueryParams,
  parseUserAgent,
} from '@/lib/user-agent-parser'

/**
 * Wrong guesses allowed per address (BK-203, customer bookings review of 24 October 2026). Guest
 * manage, payment and confirm links sit behind short codes, so guessing codes at scale could land
 * on a stranger's booking. Only codes that resolve to nothing are counted, across every server
 * copy, so people opening real links are never slowed; an address that has used up its misses is
 * refused before any lookup until the hour moves on. A mistyped link costs one.
 */
const SHORT_LINK_MISS_LIMIT = {
  prefix: 'short-link-miss',
  window: '1 h' as const,
  max: 30,
}

/**
 * What a guest sees when a short link does not work. This used to redirect to the pub homepage
 * with no word, so a guest who tapped "Are you still coming?" saw a website, thought nothing had
 * happened and rang. The route answers with a small page itself: vercel.json rewrites every path
 * on the link host to this route, so there is no separate page path to send them to.
 *
 * Self-contained on purpose (no app shell, no script): it renders instantly on a phone.
 */
function badLinkPage(status: 404 | 503): NextResponse {
  const phone = GUEST_CONTACT.phoneDisplay
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>This link did not work - The Anchor</title>
<style>
 body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:3rem 1.5rem;color:${GUEST.text}}
 main{max-width:32rem;margin:0 auto}
 h1{font-size:1.5rem;margin:0 0 1rem;color:${GUEST.green}}
 p{margin:0 0 1rem}
 a{color:${GUEST.green};font-weight:600}
</style></head>
<body><main>
<h1>Sorry, this link did not work</h1>
<p>It may have run out, or it may not have been copied in full. If you were trying to confirm or change a booking, please call us on <a href="${GUEST_CONTACT.telHref}">${phone}</a> and we will sort it out.</p>
<p>You can also visit <a href="${GUEST_CONTACT.website}">our website</a>.</p>
</main></body></html>`
  return new NextResponse(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  })
}

async function redirectForMiss(request: NextRequest): Promise<NextResponse> {
  await recordDistributedRateLimitHit(request, SHORT_LINK_MISS_LIMIT)
  return badLinkPage(404)
}

/**
 * A path that can never be a code: browsers and crawlers ask the link host for /favicon.ico,
 * /robots.txt and the like. Codes are letters, digits and hyphens, so anything with a dot is not
 * one. These get a bare 404 and are not counted, so a normal browser opening a real link cannot
 * spend its own miss allowance on its favicon request.
 */
function isNotACodePath(rawCode: string | undefined | null): boolean {
  if (!rawCode) return false
  let decoded = rawCode
  try {
    decoded = decodeURIComponent(rawCode)
  } catch {
    // An undecodable path is handled as a miss further on.
  }
  return decoded.includes('.')
}

function tooManyMisses(): NextResponse {
  return new NextResponse(
    `Too many links that do not exist have been opened from your connection. Please try again in an hour, or call us on ${GUEST_CONTACT.phoneDisplay}.`,
    { status: 429, headers: { 'Retry-After': '3600', 'Content-Type': 'text/plain; charset=utf-8' } }
  )
}
const MISSING_RELATION_CODE = '42P01'
let hasLoggedMissingAliasTable = false
const PASSTHROUGH_TRACKING_PARAMS = [
  'fbclid',
  'gclid',
  'msclkid',
  'ttclid',
  'twclid',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'utm_id',
  // Feedback-funnel provenance: lets review SMS carry ?src= through
  // l.the-anchor.pub/feedback to the landing page and into submissions.
  'src',
  // The review link's own token, so private feedback can be tied to the booking
  // it is about (src/lib/feedback/visit.ts).
  'v',
  // Return-visit emails open the booking form on the guest's usual party size. A destination
  // that already names one keeps it (see below).
  'party_size',
]

type ShortLinkRow = {
  id: string
  short_code: string
  destination_url: string
  metadata: Record<string, unknown> | null
  expires_at: string | null
}

function isMissingRelationError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === MISSING_RELATION_CODE
}

function logMissingAliasTableOnce() {
  if (hasLoggedMissingAliasTable) {
    return
  }

  hasLoggedMissingAliasTable = true
  logger.error('Short link alias table missing. Apply latest Supabase migrations to enable aliases.')
}

function normalizeShortCode(raw: string | undefined | null): string | null {
  if (!raw) return null
  try {
    const decoded = decodeURIComponent(raw)
    const normalized = decoded.trim().toLowerCase()
    if (!normalized) return null

    if (!/^[a-z0-9-]+$/.test(normalized)) return null
    return normalized
  } catch {
    return null
  }
}

function parseHttpUrl(value: string): URL | null {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function appendTrackingParams(destinationUrl: string, request: NextRequest, shortCode: string): string {
  const destination = parseHttpUrl(destinationUrl)
  if (!destination) return destinationUrl

  for (const param of PASSTHROUGH_TRACKING_PARAMS) {
    const incoming = request.nextUrl.searchParams.get(param)
    if (!incoming) continue

    if ((param.startsWith('utm_') || param === 'party_size') && destination.searchParams.has(param)) {
      continue
    }

    destination.searchParams.set(param, incoming)
  }

  if (!destination.searchParams.has('short_code')) {
    destination.searchParams.set('short_code', shortCode)
  }

  return destination.toString()
}

function readTrackingParamFromUrl(url: string, key: string): string | null {
  const parsed = parseHttpUrl(url)
  return parsed?.searchParams.get(key) || null
}

function extractClientIp(request: NextRequest): string | null {
  const forwardedFor = request.headers.get('x-forwarded-for')
  const firstForwarded = forwardedFor?.split(',')[0]?.trim()
  const candidate = firstForwarded || request.headers.get('x-real-ip') || (request as any).ip

  if (!candidate) return null

  const ipv4WithPort = candidate.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/)
  const ip = (ipv4WithPort ? ipv4WithPort[1] : candidate).trim()

  if (!ip) return null
  if (!/^[0-9a-fA-F:.]+$/.test(ip)) return null
  return ip
}

function normalizeRequestHost(value: string | null): string | null {
  if (!value) return null
  const normalized = value.split(':')[0]?.trim().toLowerCase()
  return normalized || null
}

function isMissingRequestHostColumn(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  const message = String((error as { message?: string }).message || '')
  return code === '42703' || message.includes('request_host')
}

function toMetadataRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) }
  }
  return {}
}

function getMetadataString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function getMetadataCount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  if (typeof value === 'string') {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed)
    }
  }
  return 0
}

function buildBlockedTablePaymentUrl(
  request: NextRequest,
  rawToken: string,
  reason: string
): string {
  // The guest host, not request.url: the request may arrive on the apex or the legacy domain, and
  // the guest pages are only served on the guest host.
  return new URL(
    `/g/${encodeURIComponent(rawToken)}/table-payment?state=blocked&reason=${encodeURIComponent(reason)}`,
    getGuestAppUrl()
  ).toString()
}

async function attemptTablePaymentShortLinkRecovery(params: {
  supabase: any
  resolvedLink: ShortLinkRow
  rawToken: string
  shortCode: string
}): Promise<
  | {
    state: 'reissued'
    destinationUrl: string
    tableBookingId: string
    reasonCode: 'invalid_token'
    reissueCount: number
  }
  | {
    state: 'unrecoverable'
    tableBookingId: string | null
    reasonCode: string
  }
> {
  const metadata = toMetadataRecord(params.resolvedLink.metadata)
  const tableBookingId = getMetadataString(metadata.table_booking_id)
  const customerId = getMetadataString(metadata.customer_id)

  if (!tableBookingId || !customerId) {
    return {
      state: 'unrecoverable',
      tableBookingId: tableBookingId || null,
      reasonCode: 'missing_recovery_metadata',
    }
  }

  const { data: booking, error: bookingError } = await params.supabase.from('table_bookings')
    .select('id, customer_id, status, hold_expires_at')
    .eq('id', tableBookingId)
    .maybeSingle()

  if (bookingError) {
    return {
      state: 'unrecoverable',
      tableBookingId,
      reasonCode: 'booking_lookup_failed',
    }
  }

  if (!booking) {
    return {
      state: 'unrecoverable',
      tableBookingId,
      reasonCode: 'booking_not_found',
    }
  }

  if (booking.customer_id !== customerId) {
    return {
      state: 'unrecoverable',
      tableBookingId,
      reasonCode: 'token_customer_mismatch',
    }
  }

  if (booking.status !== 'pending_payment') {
    return {
      state: 'unrecoverable',
      tableBookingId,
      reasonCode: 'booking_not_pending_payment',
    }
  }

  const holdExpiry = booking.hold_expires_at ? Date.parse(booking.hold_expires_at) : Number.NaN
  if (!Number.isFinite(holdExpiry) || holdExpiry <= Date.now()) {
    return {
      state: 'unrecoverable',
      tableBookingId,
      reasonCode: 'hold_expired',
    }
  }

  let replacementToken: Awaited<ReturnType<typeof createTablePaymentToken>>
  try {
    replacementToken = await createTablePaymentToken(params.supabase as any, {
      customerId,
      tableBookingId,
      holdExpiresAt: booking.hold_expires_at,
      appBaseUrl: getGuestAppUrl(),
    })
  } catch {
    return {
      state: 'unrecoverable',
      tableBookingId,
      reasonCode: 'token_reissue_failed',
    }
  }

  const nowIso = new Date().toISOString()
  const reissueCount = getMetadataCount(metadata.reissue_count) + 1
  const updatedMetadata: Record<string, unknown> = {
    ...metadata,
    guest_link_kind: 'table_payment',
    guest_action_type: 'payment',
    table_booking_id: tableBookingId,
    customer_id: customerId,
    reissue_count: reissueCount,
    last_reissued_at: nowIso,
  }

  const { error: updateError } = await params.supabase.from('short_links')
    .update({
      destination_url: replacementToken.url,
      metadata: updatedMetadata,
      updated_at: nowIso,
    })
    .eq('id', params.resolvedLink.id)

  if (updateError) {
    return {
      state: 'unrecoverable',
      tableBookingId,
      reasonCode: 'short_link_update_failed',
    }
  }

  logger.info('short_link_table_payment_auto_reissued', {
    metadata: {
      short_code: params.resolvedLink.short_code || params.shortCode,
      table_booking_id: tableBookingId,
      reason_code: 'invalid_token',
      reissue_count: reissueCount,
    }
  })

  return {
    state: 'reissued',
    destinationUrl: replacementToken.url,
    tableBookingId,
    reasonCode: 'invalid_token',
    reissueCount,
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  try {
    const { code: rawCode } = await params

    if (await isDistributedRateLimitExhausted(request, SHORT_LINK_MISS_LIMIT)) {
      return tooManyMisses()
    }

    if (isNotACodePath(rawCode)) {
      return new NextResponse('Not found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      })
    }

    const shortCode = normalizeShortCode(rawCode)

    if (!shortCode) {
      return redirectForMiss(request)
    }

    const supabase = createAdminClient()

    const { data: link, error } = await supabase
      .from('short_links')
      .select('id, short_code, destination_url, metadata, expires_at')
      .eq('short_code', shortCode)
      .maybeSingle()

    if (error) {
      logger.error('Short link lookup failed', {
        error: error instanceof Error ? error : new Error(String((error as { message?: unknown }).message ?? 'lookup error')),
        metadata: { short_code: shortCode, code: (error as { code?: string }).code ?? null },
      })
      return badLinkPage(503)
    }

    let resolvedLink = (link || null) as ShortLinkRow | null
    let resolvedViaAlias = false

    if (!resolvedLink) {
      const { data: alias, error: aliasError } = await supabase
        .from('short_link_aliases')
        .select('short_link_id')
        .eq('alias_code', shortCode)
        .maybeSingle()

      if (aliasError) {
        if (isMissingRelationError(aliasError)) {
          logMissingAliasTableOnce()
          return badLinkPage(503)
        }
        logger.error('Short link alias lookup failed', {
          error: new Error(String((aliasError as { message?: unknown }).message ?? 'alias lookup error')),
          metadata: { short_code: shortCode, code: (aliasError as { code?: string }).code ?? null },
        })
        return badLinkPage(503)
      }

      if (!alias) {
        return redirectForMiss(request)
      }

      const { data: targetLink, error: targetError } = await supabase
        .from('short_links')
        .select('id, short_code, destination_url, metadata, expires_at')
        .eq('id', alias.short_link_id)
        .maybeSingle()

      if (targetError) {
        logger.error('Short link alias target lookup failed', {
          error: new Error(String((targetError as { message?: unknown }).message ?? 'alias target lookup error')),
          metadata: { short_code: shortCode, code: (targetError as { code?: string }).code ?? null },
        })
        return badLinkPage(503)
      }

      if (!targetLink) {
        return redirectForMiss(request)
      }

      resolvedLink = targetLink as ShortLinkRow
      resolvedViaAlias = true
    }

    if (resolvedLink.expires_at && new Date(resolvedLink.expires_at) < new Date()) {
      return badLinkPage(404)
    }

    let redirectDestinationUrl = resolvedLink.destination_url
    const parsedDestination = parseHttpUrl(resolvedLink.destination_url)
    const tablePaymentLink = parsedDestination ? parseTablePaymentLinkFromUrl(parsedDestination) : null

    if (tablePaymentLink) {
      try {
        const preview = await getTablePaymentPreviewByRawToken(supabase, tablePaymentLink.rawToken)
        if (preview.state !== 'ready') {
          if (preview.reason === 'invalid_token') {
            const recovery = await attemptTablePaymentShortLinkRecovery({
              supabase,
              resolvedLink,
              rawToken: tablePaymentLink.rawToken,
              shortCode,
            })

            if (recovery.state === 'reissued') {
              redirectDestinationUrl = recovery.destinationUrl
            } else {
              logger.warn('short_link_table_payment_reissue_unrecoverable', {
                metadata: {
                  short_code: resolvedLink.short_code || shortCode,
                  table_booking_id: recovery.tableBookingId,
                  reason_code: recovery.reasonCode,
                }
              })
              redirectDestinationUrl = buildBlockedTablePaymentUrl(request, tablePaymentLink.rawToken, 'invalid_token')
            }
          } else {
            redirectDestinationUrl = buildBlockedTablePaymentUrl(
              request,
              tablePaymentLink.rawToken,
              preview.reason || 'internal_error'
            )
          }
        }
      } catch (error) {
        logger.error('Failed to evaluate table payment short-link destination state', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: {
            short_code: resolvedLink.short_code || shortCode,
          }
        })
        redirectDestinationUrl = buildBlockedTablePaymentUrl(request, tablePaymentLink.rawToken, 'internal_error')
      }
    }

    const finalRedirectDestinationUrl = appendTrackingParams(
      redirectDestinationUrl,
      request,
      resolvedLink.short_code || shortCode
    )

    const requestHost = normalizeRequestHost(request.headers.get('host'))
    const { deviceType: requestDeviceType } = parseUserAgent(request.headers.get('user-agent'))

    // Legacy-domain traffic is diverted to the retirement interstitial, which carries the
    // real destination so the onward link needs no second trip through this handler. The
    // click below is still recorded exactly once, against the legacy host, so the
    // retirement dashboard keeps counting as before.
    const redirectTarget = shouldShowLegacyInterstitial({
      requestHost,
      deviceType: requestDeviceType,
      isTablePaymentLink: Boolean(tablePaymentLink),
      shortCode: resolvedLink.short_code || shortCode,
    })
      ? `https://${requestHost}/legacy-link/${encodeURIComponent(resolvedLink.short_code || shortCode)}?to=${encodeURIComponent(finalRedirectDestinationUrl)}`
      : finalRedirectDestinationUrl

    // Build redirect response FIRST, sending it without waiting for click tracking
    const response = NextResponse.redirect(redirectTarget)

    // Fire click tracking in background: does NOT block the redirect
    waitUntil((async () => {
      try {
        const userAgent = request.headers.get('user-agent')
        const { deviceType, browser, os } = parseUserAgent(userAgent)
        const requestUtmParams = parseQueryParams(request.url)
        const utmParams = {
          utm_source: requestUtmParams.utm_source || readTrackingParamFromUrl(finalRedirectDestinationUrl, 'utm_source'),
          utm_medium: requestUtmParams.utm_medium || readTrackingParamFromUrl(finalRedirectDestinationUrl, 'utm_medium'),
          utm_campaign: requestUtmParams.utm_campaign || readTrackingParamFromUrl(finalRedirectDestinationUrl, 'utm_campaign'),
          // Marketing email puts the campaign-recipient id here, so a click can be traced back
          // to one contact. It was already forwarded to the destination; now it is kept.
          utm_content: requestUtmParams.utm_content || readTrackingParamFromUrl(finalRedirectDestinationUrl, 'utm_content'),
        }
        const ipAddress = extractClientIp(request)

        const clickPayload: Record<string, unknown> = clipShortLinkClickRow({
          short_link_id: resolvedLink.id,
          user_agent: userAgent,
          referrer: request.headers.get('referer'),
          ip_address: ipAddress,
          country: getCountryFromHeaders(request.headers),
          city: getCityFromHeaders(request.headers),
          region: getRegionFromHeaders(request.headers),
          device_type: deviceType,
          browser,
          os,
          utm_source: utmParams.utm_source,
          utm_medium: utmParams.utm_medium,
          utm_campaign: utmParams.utm_campaign,
          utm_content: utmParams.utm_content,
          request_host: normalizeRequestHost(request.headers.get('host')),
          metadata: resolvedViaAlias ? { alias_code: shortCode } : {}
        })

        const { error: clickInsertError } = await supabase
          .from('short_link_clicks')
          .insert(clickPayload)
        if (clickInsertError) {
          // 42703 covers either newer column being absent on an older database. Losing the
          // click entirely would be worse than losing one field of it.
          if (!isMissingRequestHostColumn(clickInsertError)) {
            throw clickInsertError
          }

          const { request_host: _requestHost, utm_content: _utmContent, ...fallbackPayload } = clickPayload
          const { error: fallbackClickInsertError } = await supabase
            .from('short_link_clicks')
            .insert(fallbackPayload)
          if (fallbackClickInsertError) throw fallbackClickInsertError
        }

        if (deviceType !== 'bot') {
          await supabase.rpc('increment_short_link_clicks', {
            p_short_link_id: resolvedLink.id
          })
        }
      } catch (err) {
        const clickError = (err && typeof err === 'object' ? err : {}) as {
          code?: unknown
          message?: unknown
          details?: unknown
          hint?: unknown
        }
        console.error('Error tracking click:', {
          short_code: resolvedLink.short_code || shortCode,
          code: clickError.code ?? null,
          message: clickError.message ?? String(err),
          details: clickError.details ?? null,
          hint: clickError.hint ?? null,
        })
      }
    })())

    return response
  } catch (error) {
    logger.error('Short link redirect failed', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return badLinkPage(503)
  }
}
