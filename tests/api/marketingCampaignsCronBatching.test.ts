import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// The marketing cron's batch behaviour (marketing email review, 19 December 2026): per-batch
// reads instead of per-recipient ones, limited send concurrency, one hold call for everything
// not reached, a short claim not read as an empty queue, the template rendered once per
// campaign, and the closure gate only worked out when a return-visit campaign needs it.

vi.mock('@/lib/cron-auth', () => ({
  authorizeCronRequest: vi.fn(() => ({ authorized: true })),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/email/unsubscribe', () => ({
  buildUnsubscribeUrl: (token: string) => `https://management.example.test/api/unsubscribe?t=${token}`,
  getOrCreateUnsubscribeUrl: vi.fn(async (_db: unknown, id: string) => `https://management.example.test/api/unsubscribe?t=minted-${id}`),
  getOrCreateContactUnsubscribeUrl: vi.fn(async (_db: unknown, id: string) => `https://management.example.test/api/unsubscribe?t=minted-${id}`),
}))
vi.mock('@/lib/cron/alerting', () => ({
  reportCronFailure: vi.fn(async () => true),
  reportCronFailureThrottled: vi.fn(async () => ({ sent: true, throttled: false })),
}))
vi.mock('@/lib/business-hours/day-hours', () => ({ loadDayHours: vi.fn() }))
vi.mock('@/lib/email/marketing/render', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/email/marketing/render')>()
  return { ...actual, prepareCampaign: vi.fn(actual.prepareCampaign) }
})

import { GET } from '@/app/api/cron/marketing-campaigns/route'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/email/emailService'
import { getOrCreateUnsubscribeUrl } from '@/lib/email/unsubscribe'
import { loadDayHours } from '@/lib/business-hours/day-hours'
import { prepareCampaign } from '@/lib/email/marketing/render'

const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111'

const CONTENT = {
  title: 'December at The Anchor',
  preheader: 'Everything on at the pub this month',
  blocks: [
    { type: 'cta_outline', data: { label: 'See what is on', url: 'https://www.the-anchor.pub/whats-on' } },
    { type: 'footer', data: { unsubscribe_url: '%%unsubscribe%%', reason_for_contact: 'You booked with us.', year: '2026' } },
  ],
}

interface Recipient {
  id: string
  campaign_id: string
  contact_id: string | null
  customer_id: string | null
  email: string
}

function recipient(n: number): Recipient {
  return {
    id: `rec-${n}`,
    campaign_id: CAMPAIGN_ID,
    contact_id: null,
    customer_id: `cust-${n}`,
    email: `guest${n}@example.test`,
  }
}

type Call = { kind: 'rpc' | 'from'; name: string; args?: unknown; op?: string; filter?: unknown }

interface Options {
  /** What each successive claim returns. */
  claims: Recipient[][]
  /** Customer ids that already have an unsubscribe token. */
  tokens?: string[]
  /** Addresses on the suppression list, or 'error' for a failed read. */
  suppressed?: string[] | 'error'
  lifecycleCampaigns?: unknown[]
  holdRpcMissing?: boolean
}

function fakeDb(options: Options, calls: Call[]) {
  let claimIndex = 0

  const builder = (table: string) => {
    const call: Call = { kind: 'from', name: table, op: 'select' }
    calls.push(call)
    const resolve = () => {
      if (table === 'marketing_settings') return { data: { batch_size: 25 }, error: null }
      if (table === 'marketing_campaigns' && call.op === 'list') {
        return { data: options.lifecycleCampaigns ?? [], error: null }
      }
      if (table === 'marketing_campaigns') {
        return {
          data: { id: CAMPAIGN_ID, subject: 'December', content: CONTENT, link_map: {}, utm_campaign: 'dec', kind: 'one_off' },
          error: null,
        }
      }
      if (table === 'email_unsubscribe_tokens') {
        const ids = (call.filter as string[]) ?? []
        return {
          data: ids.filter((id) => options.tokens?.includes(id)).map((id) => ({ token: `tok-${id}`, customer_id: id })),
          error: null,
        }
      }
      if (table === 'email_suppressions') {
        if (options.suppressed === 'error') return { data: null, error: { message: 'suppressions read failed' } }
        const emails = (call.filter as string[]) ?? []
        return { data: emails.filter((email) => (options.suppressed as string[] | undefined)?.includes(email)).map((email) => ({ email })), error: null }
      }
      if (table === 'marketing_campaign_recipients') {
        if (call.op === 'count') return { data: null, count: 0, error: null }
        return { data: { status: 'pending', voucher_id: null, attempt_count: 1 }, error: null }
      }
      return { data: null, error: null }
    }
    const chain: Record<string, unknown> = {}
    for (const method of ['eq', 'gte', 'limit', 'order']) chain[method] = () => chain
    chain.in = (_column: string, values: unknown) => {
      call.filter = values
      return chain
    }
    chain.select = (cols?: string, opts?: { head?: boolean }) => {
      if (opts?.head) call.op = 'count'
      else if (table === 'marketing_campaigns' && cols?.includes('send_days')) call.op = 'list'
      return chain
    }
    chain.update = () => {
      call.op = 'update'
      return chain
    }
    chain.maybeSingle = async () => resolve()
    chain.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onFulfilled, onRejected)
    return chain
  }

  const rpc = async (name: string, args?: Record<string, unknown>) => {
    calls.push({ kind: 'rpc', name, args })
    switch (name) {
      case 'recover_stale_marketing_claims':
        return { data: [{ recovered: 0, quarantined: 0 }], error: null }
      case 'promote_due_marketing_campaigns':
        return { data: [], error: null }
      case 'claim_marketing_recipients': {
        const rows = options.claims[claimIndex] ?? []
        claimIndex++
        return { data: rows, error: null }
      }
      case 'hold_marketing_claims':
        if (options.holdRpcMissing) return { data: null, error: { message: 'function hold_marketing_claims does not exist' } }
        return {
          data: (args?.p_recipient_ids as string[]).map((id) => ({ recipient_id: id, status: 'pending' })),
          error: null,
        }
      case 'release_marketing_claim':
      case 'finalise_marketing_send':
        return { data: null, error: null }
      case 'complete_finished_marketing_campaigns':
        return { data: 0, error: null }
      default:
        return { data: null, error: { message: `unexpected rpc ${name}` } }
    }
  }

  return { from: builder, rpc }
}

const MANAGED_ENV = ['SUSPEND_ALL_EMAIL', 'SUSPEND_ALL_COMMS', 'MARKETING_SEND_ENABLED', 'MARKETING_EMAIL_FROM_ADDRESS', 'RESEND_API_KEY'] as const

describe('marketing cron batching', () => {
  const saved: Record<string, string | undefined> = {}
  let calls: Call[]

  beforeEach(() => {
    vi.clearAllMocks()
    for (const name of MANAGED_ENV) {
      saved[name] = process.env[name]
      delete process.env[name]
    }
    process.env.MARKETING_EMAIL_FROM_ADDRESS = 'The Anchor <noreply@auth.orangejelly.co.uk>'
    process.env.RESEND_API_KEY = 're_test'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    calls = []
    vi.mocked(sendEmail).mockResolvedValue({ success: true, emailMessageId: 'em', messageId: 'pm' } as never)
  })

  afterEach(() => {
    for (const name of MANAGED_ENV) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    vi.restoreAllMocks()
  })

  const run = async (options: Options) => {
    vi.mocked(createAdminClient).mockReturnValue(fakeDb(options, calls) as never)
    const response = await GET(new NextRequest('http://localhost/api/cron/marketing-campaigns'))
    return { response, body: await response.json() }
  }
  const fromCalls = (table: string) => calls.filter((call) => call.kind === 'from' && call.name === table)
  const rpcCalls = (name: string) => calls.filter((call) => call.kind === 'rpc' && call.name === name)

  it('reads unsubscribe tokens and suppressions once per batch, and passes the suppression answer to sendEmail', async () => {
    const batch = [1, 2, 3].map(recipient)
    const { body } = await run({ claims: [batch], tokens: ['cust-1', 'cust-2'], suppressed: ['guest2@example.test'] })

    expect(body.sent).toBe(3)
    expect(fromCalls('email_unsubscribe_tokens')).toHaveLength(1)
    expect(fromCalls('email_suppressions')).toHaveLength(1)
    // Only the guest with no token yet mints one.
    expect(getOrCreateUnsubscribeUrl).toHaveBeenCalledTimes(1)
    expect(getOrCreateUnsubscribeUrl).toHaveBeenCalledWith(expect.anything(), 'cust-3')

    const sends = vi.mocked(sendEmail).mock.calls.map(([options]) => options)
    const byRecipient = Object.fromEntries(sends.map((options) => [options.marketingRecipientId, options]))
    expect(byRecipient['rec-1'].suppressionStatus).toBe('clear')
    expect(byRecipient['rec-2'].suppressionStatus).toBe('suppressed')
    expect(byRecipient['rec-1'].suppressionMode).toBe('fail_closed')
    expect(byRecipient['rec-1'].unsubscribeUrl).toBe('https://management.example.test/api/unsubscribe?t=tok-cust-1&c=rec-1')
    expect(byRecipient['rec-1'].idempotencyKey).toBe(`marketing:${CAMPAIGN_ID}:cust-1`)
    expect(byRecipient['rec-1'].html).toContain('href="https://management.example.test/api/unsubscribe?t=tok-cust-1&amp;c=rec-1"')
  })

  it('marks every address unavailable when the batch suppression read fails, so the sends are refused', async () => {
    await run({ claims: [[recipient(1), recipient(2)]], suppressed: 'error' })
    for (const [options] of vi.mocked(sendEmail).mock.calls) {
      expect(options.suppressionStatus).toBe('unavailable')
    }
  })

  it('sends with at most four in flight, starting no more than five a second', async () => {
    let inFlight = 0
    let peak = 0
    const starts: number[] = []
    vi.mocked(sendEmail).mockImplementation(async () => {
      starts.push(performance.now())
      inFlight++
      peak = Math.max(peak, inFlight)
      // A slow provider, so the sends overlap.
      await new Promise((resolve) => setTimeout(resolve, 450))
      inFlight--
      return { success: true, emailMessageId: 'em', messageId: 'pm' } as never
    })

    const { body } = await run({ claims: [[1, 2, 3, 4, 5, 6].map(recipient)] })

    expect(body.sent).toBe(6)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(4)
    // Spaced about 200ms apart; the margin absorbs timer jitter on a busy machine.
    expect(starts[starts.length - 1] - starts[0]).toBeGreaterThanOrEqual(5 * 150)
    expect(rpcCalls('finalise_marketing_send')).toHaveLength(6)
  })

  it('renders a one-off campaign once for the whole batch', async () => {
    await run({ claims: [[1, 2, 3].map(recipient)] })
    expect(prepareCampaign).toHaveBeenCalledTimes(1)
    const htmls = vi.mocked(sendEmail).mock.calls.map(([options]) => options.html as string)
    expect(new Set(htmls).size).toBe(3)
  })

  it('keeps claiming after a short batch, and stops only on an empty claim', async () => {
    const { body } = await run({ claims: [[recipient(1)], [recipient(2), recipient(3)], []] })

    expect(rpcCalls('claim_marketing_recipients')).toHaveLength(3)
    expect(body.claimed).toBe(3)
    expect(body.sent).toBe(3)
  })

  it('holds everything not reached by the deadline in one call, giving the attempt back', async () => {
    const realNow = Date.now()
    let offset = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow + offset)
    vi.mocked(sendEmail).mockImplementation(async () => {
      offset = 50_000
      return { success: true, emailMessageId: 'em', messageId: 'pm' } as never
    })

    const { body } = await run({ claims: [[1, 2, 3, 4, 5, 6].map(recipient)] })

    // Four were already in flight when the first send passed the deadline.
    expect(body.sent).toBe(4)
    expect(body.deferred).toBe(2)
    const holds = rpcCalls('hold_marketing_claims')
    expect(holds).toHaveLength(1)
    expect(holds[0].args).toEqual({ p_recipient_ids: ['rec-5', 'rec-6'], p_error: 'Run deadline reached', p_backoff_seconds: 0 })
    expect(rpcCalls('release_marketing_claim')).toHaveLength(0)
    // A one-off campaign has no voucher to give back, so nothing reads for one.
    expect(fromCalls('vouchers')).toHaveLength(0)
    expect(rpcCalls('claim_marketing_recipients')).toHaveLength(1)
  })

  it('falls back to holding one at a time when the hold function is not there yet', async () => {
    vi.mocked(sendEmail).mockResolvedValue({ success: false, error: 'API key is invalid', providerStatus: 403 } as never)

    const { response, body } = await run({ claims: [[recipient(1), recipient(2)]], holdRpcMissing: true })

    expect(response.status).toBe(503)
    expect(body.held).toBe('provider_credentials')
    expect(rpcCalls('hold_marketing_claims')).toHaveLength(1)
    expect(rpcCalls('release_marketing_claim').map((call) => (call.args as { p_failure_class: string }).p_failure_class)).toEqual([
      'retryable',
      'retryable',
    ])
  })

  it('does not read the venue hours when no return-visit campaign is due', async () => {
    const { body } = await run({ claims: [[recipient(1)]], lifecycleCampaigns: [] })

    expect(loadDayHours).not.toHaveBeenCalled()
    expect(rpcCalls('promote_due_marketing_campaigns')[0].args).toEqual({ p_include_lifecycle: false })
    expect(body.lifecycleGate).toBeNull()
  })

  it('does not read the venue hours for a return-visit campaign already promoted today', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date())
    await run({
      claims: [[]],
      lifecycleCampaigns: [{ send_days: [1, 2, 3, 4, 5, 6, 7], promote_at_local: '00:00:00', last_promoted_on: today }],
    })
    expect(loadDayHours).not.toHaveBeenCalled()
  })
})
