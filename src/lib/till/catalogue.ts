import 'server-only'
import { z } from 'zod'
import { logger } from '@/lib/logger'

/**
 * The till's own product list (OJ-EPOS), read server to server for the voucher type rules form,
 * so a voucher's rules can name the till's own product ids and category codes.
 *
 * GET {TILL_BASE_URL}/api/feed/catalogue with `Authorization: Bearer {TILL_PERFORMANCE_KEY}`
 * (the same address and key as the Performance page).
 *
 * Fails closed, like the performance feed: a missing setting, a network fault, a timeout, any
 * answer but 200 with `success: true`, or a body that does not match the shape below gives an
 * error result, never an empty list that would let rules be saved against nothing.
 */

const TIMEOUT_MS = 10_000

const catalogueSchema = z.object({
  generated_at: z.string().datetime({ offset: true }),
  categories: z.array(z.object({ code: z.string().min(1), name: z.string() })),
  products: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
      category_code: z.string().nullable(),
      is_present: z.boolean(),
    })
  ),
})

const envelopeSchema = z.object({ success: z.literal(true), data: catalogueSchema })

export type TillCatalogue = z.infer<typeof catalogueSchema>
export type TillCatalogueProduct = TillCatalogue['products'][number]

type TillCatalogueFailure = 'not_configured' | 'unreachable' | 'timeout' | 'bad_status' | 'malformed'

export type TillCatalogueResult =
  | { ok: true; catalogue: TillCatalogue }
  | { ok: false; reason: TillCatalogueFailure; status?: number }

type TillConfig = { url: string; key: string }

/** The feed address and key, or null when either is missing or unusable. Plain http only for a till on this machine. */
function readTillConfig(): TillConfig | null {
  const base = process.env.TILL_BASE_URL?.trim()
  const key = process.env.TILL_PERFORMANCE_KEY?.trim()
  if (!base || !key) return null
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return null
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return null
  return { url: `${base.replace(/\/+$/, '')}/api/feed/catalogue`, key }
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : ''
}

function fail(reason: TillCatalogueFailure, status?: number): TillCatalogueResult {
  // The status and reason only: never the key or the address.
  logger.error('Till catalogue feed could not be read', {
    action: 'till_catalogue_feed',
    metadata: { reason, ...(status !== undefined ? { status } : {}) },
  })
  return { ok: false, reason, ...(status !== undefined ? { status } : {}) }
}

/** Reads the till's product list. Never throws. */
export async function getTillCatalogue(): Promise<TillCatalogueResult> {
  const config = readTillConfig()
  if (!config) return fail('not_configured')

  let response: Response
  try {
    response = await fetch(config.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.key}`, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    const name = errorName(error)
    return fail(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable')
  }

  if (response.status !== 200) return fail('bad_status', response.status)

  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    const name = errorName(error)
    if (name === 'TimeoutError' || name === 'AbortError') return fail('timeout', response.status)
    return fail('malformed', response.status)
  }

  const parsed = envelopeSchema.safeParse(body)
  if (!parsed.success) return fail('malformed', response.status)
  return { ok: true, catalogue: parsed.data.data }
}
