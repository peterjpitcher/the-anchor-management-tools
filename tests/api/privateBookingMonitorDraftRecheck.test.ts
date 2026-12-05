import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

/**
 * The daily safety net in the private booking monitor (owner decision, 5 December 2026): every
 * draft with a settled deposit and a future event date is asked whether it can now be confirmed
 * (cause 'daily_recheck'), and the run reports how many it asked about and how many it confirmed.
 * confirmIfReady itself is tested in tests/services/privateBookingConfirmIfReady.test.ts.
 */

vi.mock('@/services/private-bookings/attention', () => ({
  runHireAttentionCheck: vi.fn(async () => ({ listed: 0, emailed: false })),
}))
vi.mock('@/lib/cron-auth', () => ({ authorizeCronRequest: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/services/sms-queue', () => ({ SmsQueueService: { queueAndSend: vi.fn() } }))
vi.mock('@/lib/private-bookings/messenger', () => ({ sendPrivateBookingMessage: vi.fn() }))
vi.mock('@/services/private-bookings', () => ({ PrivateBookingService: { expireBooking: vi.fn() } }))
vi.mock('@/lib/twilio', () => ({ sendSMS: vi.fn() }))
vi.mock('@/lib/cron-run-results', () => ({
  persistCronRunResult: vi.fn().mockResolvedValue(undefined),
  recoverCronRunLock: vi.fn().mockResolvedValue({ result: 'already_running', runId: 'run-1' }),
}))
vi.mock('@/lib/events/review-link', () => ({ getGoogleReviewLink: vi.fn().mockResolvedValue('https://g.page/r/test') }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn(async () => undefined) }))
const confirmIfReady = vi.hoisted(() => vi.fn())
vi.mock('@/services/private-bookings/confirmation', () => ({ confirmIfReady }))

import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { GET } from '@/app/api/cron/private-booking-monitor/route'

type Call = { method: string; args: unknown[] }

/**
 * A database that answers every query with nothing, except the monitor's own run record and the
 * query for settled drafts, which it answers with `drafts` (or an error).
 */
function stubDatabase(options: { drafts: Array<{ id: string }>; draftsError?: { message: string } }) {
  const queries: Array<{ table: string; calls: Call[] }> = []

  function chain(table: string): unknown {
    const calls: Call[] = []
    queries.push({ table, calls })
    const resolveRows = () => {
      const isDraftRecheck =
        table === 'private_bookings' &&
        calls.some((call) => call.method === 'eq' && call.args[0] === 'status' && call.args[1] === 'draft') &&
        calls.some((call) => call.method === 'limit' && call.args[0] === 100) &&
        calls.some((call) => call.method === 'order' && call.args[0] === 'event_date')
      if (isDraftRecheck) {
        return options.draftsError ? { data: null, error: options.draftsError } : { data: options.drafts, error: null }
      }
      return { data: [], error: null, count: 0 }
    }
    return proxyOf(function () {} as unknown as Record<string, unknown>, calls, table, resolveRows)
  }

  // Every method call returns the same kind of proxy, so the recorded calls accumulate on one query.
  function proxyOf(target: Record<string, unknown>, calls: Call[], table: string, resolveRows: () => unknown): unknown {
    return new Proxy(target, {
      get(_t, property: string) {
        if (property === 'then') return (resolve: (value: unknown) => unknown) => resolve(resolveRows())
        return (...args: unknown[]) => {
          calls.push({ method: property, args })
          if (property === 'single' || property === 'maybeSingle') {
            return Promise.resolve(table === 'cron_job_runs' ? { data: { id: 'run-1' }, error: null } : { data: null, error: null })
          }
          return proxyOf(target, calls, table, resolveRows)
        }
      },
    })
  }

  const client = { from: vi.fn((table: string) => chain(table)), rpc: vi.fn(async () => ({ data: null, error: null })) }
  ;(createAdminClient as unknown as Mock).mockReturnValue(client)
  return { queries }
}

async function runMonitor() {
  const response = await GET(new Request('http://localhost/api/cron/private-booking-monitor') as never)
  return { response, payload: await response.json() }
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(authorizeCronRequest as unknown as Mock).mockReturnValue({ authorized: true })
  confirmIfReady.mockResolvedValue({ confirmed: false, blockers: [] })
})

describe('the monitor re-checks settled drafts', () => {
  it('asks about every settled draft, with the cause daily_recheck, and reports the counts', async () => {
    stubDatabase({ drafts: [{ id: 'draft-1' }, { id: 'draft-2' }, { id: 'draft-3' }] })
    confirmIfReady.mockImplementation(async (id: string) => ({ confirmed: id === 'draft-2', blockers: [] }))

    const { response, payload } = await runMonitor()

    expect(response.status).toBe(200)
    expect(confirmIfReady.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ['draft-1', 'daily_recheck'],
      ['draft-2', 'daily_recheck'],
      ['draft-3', 'daily_recheck'],
    ])
    expect(payload.stats).toMatchObject({ draftsRechecked: 3, draftsAutoConfirmed: 1 })
  })

  it('asks only about paid or waived drafts, in the future, with a real date', async () => {
    const { queries } = stubDatabase({ drafts: [] })

    await runMonitor()

    const query = queries.find((entry) => entry.table === 'private_bookings' && entry.calls.some((call) => call.method === 'order' && call.args[0] === 'event_date'))
    expect(query).toBeDefined()
    const methods = (query as { calls: Call[] }).calls
    expect(methods).toContainEqual({ method: 'eq', args: ['status', 'draft'] })
    expect(methods).toContainEqual({ method: 'or', args: ['deposit_paid_date.not.is.null,deposit_waived.eq.true'] })
    expect(methods.find((call) => call.method === 'gte' && call.args[0] === 'event_date')).toBeDefined()
    expect(methods).toContainEqual({ method: 'or', args: ['date_tbd.is.null,date_tbd.eq.false'] })
  })

  it('does nothing when there are no settled drafts', async () => {
    stubDatabase({ drafts: [] })

    const { payload } = await runMonitor()

    expect(confirmIfReady).not.toHaveBeenCalled()
    expect(payload.stats).toMatchObject({ draftsRechecked: 0, draftsAutoConfirmed: 0 })
  })

  it('does not fail the run when the query fails', async () => {
    stubDatabase({ drafts: [], draftsError: { message: 'connection reset' } })

    const { response, payload } = await runMonitor()

    expect(response.status).toBe(200)
    expect(payload.success).toBe(true)
    expect(confirmIfReady).not.toHaveBeenCalled()
  })

  it('does not fail the run when the re-check itself throws', async () => {
    stubDatabase({ drafts: [{ id: 'draft-1' }] })
    confirmIfReady.mockRejectedValue(new Error('boom'))

    const { response, payload } = await runMonitor()

    expect(response.status).toBe(200)
    expect(payload.success).toBe(true)
  })

  it('is refused without the cron secret', async () => {
    ;(authorizeCronRequest as unknown as Mock).mockReturnValue({ authorized: false, reason: 'bad secret' })
    stubDatabase({ drafts: [{ id: 'draft-1' }] })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const { response } = await (async () => ({ response: await GET(new Request('http://localhost/x') as never) }))()

    expect(response.status).toBe(401)
    expect(confirmIfReady).not.toHaveBeenCalled()
  })
})
