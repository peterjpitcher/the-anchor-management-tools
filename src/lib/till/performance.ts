import 'server-only'
import { z } from 'zod'
import { logger } from '@/lib/logger'

/**
 * Live takings from the new till (OJ-EPOS), read server to server for the Cashing Up
 * Performance page.
 *
 * GET {TILL_BASE_URL}/api/feed/performance with `Authorization: Bearer {TILL_PERFORMANCE_KEY}`.
 * All money is integer pence, dates are `YYYY-MM-DD` and times `HH:MM` on the London clock.
 *
 * Fails closed: a missing setting, a network fault, a timeout, any answer but 200 with
 * `success: true`, or a body that does not match the shape below gives an error result, never a
 * view of zeros, so a fault can never pass for a quiet day. Both settings are read at call time
 * with no fallback (like TILL_FOH_USER_ID), so the rest of the app boots without them.
 */

const TIMEOUT_MS = 10_000

const pence = z.number().int()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const clockTime = z.string().regex(/^\d{2}:\d{2}$/)

const pointSchema = z.object({ label: z.string(), value: pence })

const againstTargetSchema = z.object({
  takings: pence,
  target: pence.nullable(),
  toGo: pence.nullable(),
  percent: z.number().finite().nullable(),
  daysWithoutTarget: z.number().int().min(0),
})

const totalWithPointsSchema = z.object({ total: pence, points: z.array(pointSchema) })

const viewSchema = z.object({
  today: isoDate,
  hours: z.union([
    z.object({ opens: clockTime, closes: clockTime }),
    z.object({ closed: z.literal(true) }),
    z.object({ unknown: z.literal(true) }),
  ]),
  todayFigures: againstTargetSchema,
  byHour: z.array(pointSchema),
  past7: totalWithPointsSchema,
  weekToDate: againstTargetSchema.extend({ points: z.array(pointSchema) }),
  past30: totalWithPointsSchema,
  monthToDate: againstTargetSchema.extend({ points: z.array(pointSchema) }),
  targetsSyncedAt: z.string().datetime({ offset: true }).nullable(),
  targetsHandLoaded: z.boolean(),
  practiceTargets: z.boolean(),
  rehearsal: z.boolean(),
  // The first and last dates whose takings include Tabology history, imported into the till
  // (owner, 8 December 2026). Null when none do; absent from a till that predates it.
  tabology: z.object({ from: isoDate, to: isoDate }).nullable().optional(),
})

const envelopeSchema = z.object({ success: z.literal(true), data: viewSchema })

export type TillPerformanceView = z.infer<typeof viewSchema>
export type TillAgainstTarget = z.infer<typeof againstTargetSchema>
export type TillHours = TillPerformanceView['hours']
export type TillChartPoint = z.infer<typeof pointSchema>
export type TillTabologyDates = NonNullable<TillPerformanceView['tabology']>

type TillPerformanceFailure = 'not_configured' | 'unreachable' | 'timeout' | 'bad_status' | 'malformed'

export type TillPerformanceResult =
  | { ok: true; view: TillPerformanceView }
  | { ok: false; reason: TillPerformanceFailure; status?: number }

type TillConfig = { url: string; key: string }

/**
 * The feed address and key, or null when either is missing or the address is unusable. The key
 * is sent as a bearer token, so plain http is accepted only for a till on this machine.
 */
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
  return { url: `${base.replace(/\/+$/, '')}/api/feed/performance`, key }
}

/** A thrown value's name. A timeout is a DOMException, which is not always an Error instance. */
function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : ''
}

function fail(reason: TillPerformanceFailure, status?: number): TillPerformanceResult {
  // The status and reason only: never the key or the address.
  logger.error('Till performance feed could not be read', {
    action: 'till_performance_feed',
    metadata: { reason, ...(status !== undefined ? { status } : {}) },
  })
  return { ok: false, reason, ...(status !== undefined ? { status } : {}) }
}

/** Reads the till's performance view. Never throws. */
export async function getTillPerformance(): Promise<TillPerformanceResult> {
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
  return { ok: true, view: parsed.data.data }
}
