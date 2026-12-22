import type { Breadcrumb, ErrorEvent } from '@sentry/nextjs'

/**
 * Scrubbing for everything that leaves the app for Sentry. Pure functions with no Sentry runtime
 * dependency, so they are unit-tested directly (tests/lib/sentry/scrub.test.ts).
 *
 * The app holds customer names, phones, emails and payment data, and public pages carry signed
 * tokens in the path or the query string. None of that may reach Sentry. Free text cannot be
 * proven clean, so this is a safety net on top of `dataCollection` in ./options, not a licence to log
 * personal data.
 */

const EMAIL_PATTERN = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g

// UK numbers (0 or +44 / 0044 prefix, 10 or 11 digits, spaces, hyphens or brackets allowed) and
// any other E.164 number (+ then 8 to 15 digits). The lookbehind stops it eating the middle of a
// longer identifier, such as a UUID segment or a timestamp.
const UK_PHONE_PATTERN = /(?<![\w.+-])(?:(?:\+|00)44[\s-]?\(?0?\)?|0)(?:[\s-]?\d){9,10}(?![\w-])/g
const E164_PATTERN = /(?<![\w.+-])\+\d(?:[\s-]?\d){7,14}(?![\w-])/g

const URL_IN_TEXT_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi

const EMAIL_REPLACEMENT = '[email]'
const PHONE_REPLACEMENT = '[phone]'
const REDACTED = '[redacted]'
const TOKEN_REPLACEMENT = ':token'

// Keys whose value is dropped whole, wherever they sit in extra data or contexts.
const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(e?mail|phone|mobile|tel|telephone|password|passwd|secret|token|authorization|cookie|cookies|api[_-]?key|apikey|signature|iban|sort[_-]?code|account[_-]?number|card|pan|cvv|dob|birth|address|postcode)([_-]|$)|^(first|last|full|customer|guest|contact|display)[_-]?name$|(email|phone|token|secret|password|key)$/i

// A query parameter is token-like when its name says so or its value is a long opaque string.
const SENSITIVE_QUERY_KEY_PATTERN = /token|secret|key|sig|signature|code|auth|password|session|jwt|hash/i
const OPAQUE_VALUE_PATTERN = /^[A-Za-z0-9._~+/=-]{20,}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// A path segment that is a signed token (/sign/<token>, /g/<token>/..., /invoice-portal/<token>).
const OPAQUE_SEGMENT_PATTERN = /^[A-Za-z0-9._~%+=-]{24,}$/

// Health and free text, matched anywhere in the key so that camelCase names (dietaryNote,
// allergyDetail, specialRiskNotes) are caught too. Sentry's terms forbid health details. A job
// payload carries the text of an SMS, and a database error's details and hint can quote the row.
// "health" alone is left out: metadata.health on the PayPal webhook check is a status, not a person.
const FREE_TEXT_KEY_PATTERN =
  /allerg|dietar|medical|illness|disab|accessib|special[_-]?(req|risk)|sick[_-]?reason|guest[_-]?reason|treatment|notes?$|requirements$|payload|message[_-]?body|^body$|^details$|^hint$|health[_-]?(data|records?|details)/i

// Postgres quotes the row it refused: Failing row contains (...), Key (name)=(value), and invalid
// input syntax for type uuid: "the value". A refused booking row holds allergies and notes. [\s\S],
// not ., so that text running over several lines is removed whole.
const DB_FAILING_ROW_PATTERN = /\bFailing row contains \([\s\S]*\)/g
const DB_KEY_VALUE_PATTERN = /\bKey \([^)]*\)=\([^)]*\)/g
const DB_BAD_INPUT_PATTERN = /(\binvalid input (?:syntax|value) for [^:"\n]*: )"[^"]*"/g
// JSON.parse quotes the start of what it could not read, shortened with ... by newer Node.
const JSON_SNIPPET_PATTERN = /(\bUnexpected token [^,\n]*, )"[^"]*"((?:\.\.\.)? is not valid JSON)/g

// The visitor's internet address, under any of its usual names.
const IP_KEY_PATTERN = /^(client|remote|user|visitor)?[_-]?ip([_-]?addr(ess)?)?$|^remote[_-]?addr$|forwarded[_-]?for$/i

const MAX_DEPTH = 8

/** Redacts email addresses and phone numbers inside free text. */
export function scrubText(text: string): string {
  return text
    .replace(DB_FAILING_ROW_PATTERN, 'Failing row contains ([redacted])')
    .replace(DB_KEY_VALUE_PATTERN, 'Key ([redacted])')
    .replace(DB_BAD_INPUT_PATTERN, `$1"${REDACTED}"`)
    .replace(JSON_SNIPPET_PATTERN, `$1"${REDACTED}"$2`)
    // Links inside free text (an SMS body in a logged job payload, say) can carry signed guest
    // tokens, so each one gets the same path and query scrubbing as a request URL.
    .replace(URL_IN_TEXT_PATTERN, (url) => scrubUrl(url))
    .replace(EMAIL_PATTERN, EMAIL_REPLACEMENT)
    .replace(UK_PHONE_PATTERN, PHONE_REPLACEMENT)
    .replace(E164_PATTERN, PHONE_REPLACEMENT)
}

function scrubPathname(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => {
      if (!segment || UUID_PATTERN.test(segment)) return segment
      return OPAQUE_SEGMENT_PATTERN.test(segment) ? TOKEN_REPLACEMENT : scrubText(segment)
    })
    .join('/')
}

function scrubQueryValue(key: string, value: string): string {
  if (SENSITIVE_QUERY_KEY_PATTERN.test(key) || OPAQUE_VALUE_PATTERN.test(value)) {
    return REDACTED
  }
  return scrubText(value)
}

/** Redacts a bare query string (with or without the leading question mark). */
export function scrubQueryString(query: string): string {
  const raw = query.startsWith('?') ? query.slice(1) : query
  if (!raw) return query
  const params = new URLSearchParams(raw)
  const out: string[] = []
  params.forEach((value, key) => {
    out.push(`${encodeURIComponent(key)}=${encodeURIComponent(scrubQueryValue(key, value))}`)
  })
  return out.join('&')
}

/** Redacts token-like path segments, token-like query values and any hash fragment in a URL. */
export function scrubUrl(url: string): string {
  const hashIndex = url.indexOf('#')
  const withoutHash = hashIndex === -1 ? url : url.slice(0, hashIndex)
  const queryIndex = withoutHash.indexOf('?')
  const base = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex)
  const query = queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1)

  // Keep the scheme and host out of the segment rewrite.
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)?(.*)$/i.exec(base)
  const origin = match?.[1] ?? ''
  const path = match?.[2] ?? base
  const scrubbedQuery = query ? scrubQueryString(query) : ''
  return `${origin}${scrubPathname(path)}${scrubbedQuery ? `?${scrubbedQuery}` : ''}`
}

/** Recursively scrubs strings and drops values held under sensitive keys. Never mutates input. */
function scrubValue(value: unknown, depth = 0, key?: string): unknown {
  if (key && (SENSITIVE_KEY_PATTERN.test(key) || IP_KEY_PATTERN.test(key) || FREE_TEXT_KEY_PATTERN.test(key)) && value !== null && value !== undefined) {
    return REDACTED
  }
  // A bare path, such as the request_path Next.js puts in an event's contexts, can hold a signed token.
  if (typeof value === 'string') return scrubText(value.startsWith('/') ? scrubUrl(value) : value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return '[truncated]'
  if (Array.isArray(value)) return value.map((entry) => scrubValue(entry, depth + 1))
  if (value instanceof Error) {
    return { name: value.name, message: scrubText(value.message) }
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrubValue(v, depth + 1, k)]),
  )
}

/** Scrubs a metadata object (the `metadata` of a logger context) before it goes to Sentry. */
export function scrubRecord(record: Record<string, unknown>): Record<string, unknown> {
  return scrubValue(record) as Record<string, unknown>
}

// Named, not refused: Vercel and Next.js put the visitor's address and the page's whole path, signed
// token included, in headers of their own (x-vercel-forwarded-for, next-url), and may add more.
const KEPT_HEADERS = new Set(['user-agent', 'referer', 'host'])

/**
 * Sentry `beforeBreadcrumb`. Console breadcrumbs are dropped: our logger prints a context blob
 * (metadata, ids) to the console, and that must not ride along on an event. Every other
 * breadcrumb has its message, URLs and data scrubbed.
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.category === 'console') return null
  const next: Breadcrumb = { ...breadcrumb }
  if (typeof next.message === 'string') next.message = scrubText(next.message)
  if (next.data) {
    const data = scrubValue(next.data) as Record<string, unknown>
    for (const urlKey of ['url', 'from', 'to']) {
      const raw = (next.data as Record<string, unknown>)[urlKey]
      if (typeof raw === 'string') data[urlKey] = scrubUrl(raw)
    }
    next.data = data
  }
  return next
}

/** Built files keep their long names, which stack traces need. Only a page's own address is scrubbed. */
function scrubFrameFile(file: string): string {
  return /^https?:/i.test(file) && !file.includes('/_next/') ? scrubUrl(file) : file
}

/**
 * Sentry `beforeSend`. Removes cookies, authorisation headers and request bodies; redacts
 * token-like URL parts, emails and phone numbers in messages, exception values, breadcrumbs, extra
 * data and contexts; reduces the user to an id only.
 */
export function scrubEvent<T extends ErrorEvent>(event: T): T {
  const next: T = { ...event }

  if (next.request) {
    const request = { ...next.request }
    delete request.cookies
    delete request.data
    // Holds REMOTE_ADDR, the visitor's internet address.
    delete request.env
    if (request.headers) {
      request.headers = Object.fromEntries(
        Object.entries(request.headers).filter(([name]) => KEPT_HEADERS.has(name.toLowerCase())),
      )
      if (typeof request.headers.referer === 'string') request.headers.referer = scrubUrl(request.headers.referer)
      if (typeof request.headers.Referer === 'string') request.headers.Referer = scrubUrl(request.headers.Referer)
    }
    if (typeof request.url === 'string') request.url = scrubUrl(request.url)
    if (typeof request.query_string === 'string') {
      request.query_string = scrubQueryString(request.query_string)
    } else if (request.query_string) {
      request.query_string = scrubValue(request.query_string) as typeof request.query_string
    }
    next.request = request
  }

  if (typeof next.message === 'string') next.message = scrubText(next.message)
  if (next.logentry?.message) {
    next.logentry = { ...next.logentry, message: scrubText(next.logentry.message) }
  }
  if (typeof next.transaction === 'string') next.transaction = scrubUrl(next.transaction)

  if (next.exception?.values) {
    next.exception = {
      ...next.exception,
      values: next.exception.values.map((entry) => ({
        ...entry,
        ...(typeof entry.value === 'string' ? { value: scrubText(entry.value) } : {}),
        ...(entry.stacktrace?.frames
          ? {
              stacktrace: {
                ...entry.stacktrace,
                // A script written into a page is named by the page's own address.
                frames: entry.stacktrace.frames.map((frame) => ({
                  ...frame,
                  vars: undefined,
                  ...(frame.filename ? { filename: scrubFrameFile(frame.filename) } : {}),
                  ...(frame.abs_path ? { abs_path: scrubFrameFile(frame.abs_path) } : {}),
                })),
              },
            }
          : {}),
      })),
    }
  }

  if (next.breadcrumbs) {
    next.breadcrumbs = next.breadcrumbs
      .map((crumb) => scrubBreadcrumb(crumb))
      .filter((crumb): crumb is Breadcrumb => crumb !== null)
  }

  if (next.extra) next.extra = scrubRecord(next.extra)
  if (next.contexts) next.contexts = scrubRecord(next.contexts) as typeof next.contexts

  if (next.user) {
    const id = next.user.id
    next.user = id !== undefined && id !== null && id !== '' ? { id: String(id) } : undefined
  }

  return next
}
