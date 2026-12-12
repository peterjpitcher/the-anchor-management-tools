import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.orangejelly.co.uk' }))

import { runRightToWorkDaily, expiryClaimKey, missingClaimKey, type RightToWorkDailyDeps } from '@/lib/employees/right-to-work-daily'

/**
 * The daily right to work job: who is listed, which warnings are due, and that nothing goes
 * twice. Run under London and UTC (the dates are plain London dates, so both must agree).
 */

type Row = Record<string, unknown>

interface World {
  employees: Row[]
  records: Row[]
  notices: Row[]
  setting: unknown
  failNoticeInsert?: boolean
}

function fakeAdmin(world: World) {
  const from = (table: string) => {
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select'
    let payload: Row = {}
    let keys: string[] = []
    const c: Record<string, unknown> = {}
    const settle = (): { data: unknown; error: unknown } => {
      if (table === 'employees') return { data: world.employees, error: null }
      if (table === 'employee_right_to_work') return { data: world.records, error: null }
      if (table === 'system_settings') return { data: world.setting === undefined ? null : { value: world.setting, updated_at: null }, error: null }
      if (table === 'right_to_work_notices') {
        if (op === 'insert') {
          if (world.failNoticeInsert) return { data: null, error: { code: '42501', message: 'denied' } }
          if (world.notices.some((row) => row.claim_key === payload.claim_key)) return { data: null, error: { code: '23505', message: 'duplicate' } }
          world.notices.push({ ...payload })
          return { data: null, error: null }
        }
        if (op === 'update') {
          for (const row of world.notices) if (keys.includes(row.claim_key as string)) Object.assign(row, payload)
          return { data: null, error: null }
        }
        if (op === 'delete') {
          world.notices = world.notices.filter((row) => !keys.includes(row.claim_key as string))
          return { data: null, error: null }
        }
      }
      throw new Error(`Unexpected table ${table}`)
    }
    c.select = () => c
    c.eq = () => c
    c.insert = (row: Row) => { op = 'insert'; payload = row; return c }
    c.update = (row: Row) => { op = 'update'; payload = row; return c }
    c.delete = () => { op = 'delete'; return c }
    c.in = (column: string, values: string[]) => { if (column === 'claim_key') keys = values; return c }
    c.maybeSingle = async () => settle()
    c.then = (resolve: (value: unknown) => unknown) => Promise.resolve(settle()).then(resolve)
    return c
  }
  return { from } as never
}

const TODAY = '2026-12-14'
const sendEmail = vi.fn()

function person(id: string, extra: Row = {}): Row {
  return {
    employee_id: id,
    first_name: id.toUpperCase(),
    last_name: 'Test',
    preferred_name: null,
    status: 'Active',
    employment_end_date: null,
    onboarding_completed_at: '2026-06-01T09:00:00Z',
    created_at: '2026-06-01T09:00:00Z',
    ...extra,
  }
}

function record(id: string, extra: Row = {}): Row {
  return { employee_id: id, check_method: 'manual', verification_date: '2026-06-02', document_expiry_date: null, ...extra }
}

function plusDays(days: number): string {
  return new Date(Date.parse(`${TODAY}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

function deps(world: World, extra: Partial<RightToWorkDailyDeps> = {}): Partial<RightToWorkDailyDeps> {
  return {
    admin: () => fakeAdmin(world),
    today: () => TODAY,
    suspensionReason: () => null,
    sendEmail,
    ...extra,
  }
}

function world(partial: Partial<World> = {}): World {
  return { employees: [], records: [], notices: [], setting: undefined, ...partial }
}

beforeEach(() => {
  vi.clearAllMocks()
  sendEmail.mockResolvedValue({ success: true })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('the daily list', () => {
  it('sends nothing when everyone has a valid check', async () => {
    const w = world({ employees: [person('a')], records: [record('a')] })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.missing).toBe(0)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(w.notices).toHaveLength(0)
  })

  it('lists staff with no record, no method or an expired document, to the manager inbox', async () => {
    const w = world({
      employees: [person('a'), person('b'), person('c'), person('d')],
      records: [record('b', { check_method: null }), record('c', { document_expiry_date: '2026-12-01' }), record('d')],
    })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.missing).toBe(3)
    expect(result.missingEmailSent).toBe(true)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const sent = sendEmail.mock.calls[0][0]
    expect(sent.to).toBe('manager@the-anchor.pub')
    expect(sent.subject).toBe('Right to work: 3 members of staff have no valid check recorded')
    expect(w.notices.map((n) => n.claim_key)).toEqual([missingClaimKey(TODAY)])
    expect(w.notices[0].status).toBe('sent')
  })

  it('is idempotent: a second run on the same day sends nothing', async () => {
    const w = world({ employees: [person('a')] })
    await runRightToWorkDaily(deps(w))
    const second = await runRightToWorkDaily(deps(w))
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(second.missingEmailSent).toBe(false)
    expect(second.alreadyDone).toBe(1)
  })

  it('does not list someone who has left or is past their last working day', async () => {
    const w = world({
      employees: [person('a', { status: 'Started Separation', employment_end_date: '2026-12-10' }), person('b', { status: 'Started Separation', employment_end_date: '2026-12-14' })],
    })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.missing).toBe(1)
  })

  it('marks a new starter as one who cannot be rostered', async () => {
    const w = world({ employees: [person('a', { onboarding_completed_at: '2026-12-14T09:00:00Z' })] })
    await runRightToWorkDaily(deps(w))
    expect(sendEmail.mock.calls[0][0].text).toContain('(cannot be rostered or clock in)')
  })

  it('marks everyone when the switch is on', async () => {
    const w = world({ employees: [person('a')], setting: { value: true } })
    await runRightToWorkDaily(deps(w))
    expect(sendEmail.mock.calls[0][0].text).toContain('(cannot be rostered or clock in)')
  })
})

describe('the expiry warnings', () => {
  it('warns at 60, 30, 7 and 0 days in one batched email, and not at other distances', async () => {
    const w = world({
      employees: [person('a'), person('b'), person('c'), person('d'), person('e'), person('f')],
      records: [
        record('a', { document_expiry_date: plusDays(60) }),
        record('b', { document_expiry_date: plusDays(30) }),
        record('c', { document_expiry_date: plusDays(7) }),
        record('d', { document_expiry_date: plusDays(0) }),
        record('e', { document_expiry_date: plusDays(90) }),
        record('f'),
      ],
    })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.warningsDue).toBe(4)
    expect(result.warningsSent).toBe(4)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(w.notices.map((n) => n.claim_key).sort()).toEqual([
      expiryClaimKey('a', plusDays(60), 60),
      expiryClaimKey('b', plusDays(30), 30),
      expiryClaimKey('c', plusDays(7), 7),
      expiryClaimKey('d', plusDays(0), 0),
    ].sort())
  })

  it('is idempotent per person per threshold, and only sends the new ones', async () => {
    const w = world({ employees: [person('a'), person('b')], records: [record('a', { document_expiry_date: plusDays(30) })] })
    await runRightToWorkDaily(deps(w))
    sendEmail.mockClear()
    const again = await runRightToWorkDaily(deps(w))
    expect(again.expiryEmailSent).toBe(false)
    // Only the daily list (for b) can go again, and it is claimed for today too.
    expect(sendEmail).not.toHaveBeenCalled()

    // A second person reaches 30 days later the same day: only that one is sent.
    w.records.push(record('b', { document_expiry_date: plusDays(30) }))
    const third = await runRightToWorkDaily(deps(w))
    expect(third.warningsSent).toBe(1)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0].text).toContain('- B:')
    expect(sendEmail.mock.calls[0][0].text).not.toContain('- A:')
  })

  it('catches up a missed day with the threshold reached, once', async () => {
    const w = world({ employees: [person('a')], records: [record('a', { document_expiry_date: plusDays(28) })] })
    const first = await runRightToWorkDaily(deps(w))
    expect(first.warningsSent).toBe(1)
    expect(w.notices.some((n) => n.claim_key === expiryClaimKey('a', plusDays(28), 30))).toBe(true)
    const again = await runRightToWorkDaily(deps(w))
    expect(again.warningsSent).toBe(0)
  })

  it('warns again for a renewed document', async () => {
    const w = world({ employees: [person('a')], records: [record('a', { document_expiry_date: plusDays(7) })] })
    await runRightToWorkDaily(deps(w))
    w.records = [record('a', { document_expiry_date: plusDays(30) })]
    const result = await runRightToWorkDaily(deps(w))
    expect(result.warningsSent).toBe(1)
  })

  it('skips someone who leaves before their document expires', async () => {
    const w = world({
      employees: [person('a', { status: 'Started Separation', employment_end_date: plusDays(5) })],
      records: [record('a', { document_expiry_date: plusDays(7) })],
    })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.warningsDue).toBe(0)
  })

  it('leaves an already lapsed document to the daily list', async () => {
    const w = world({ employees: [person('a')], records: [record('a', { document_expiry_date: plusDays(-1) })] })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.warningsDue).toBe(0)
    expect(result.missing).toBe(1)
  })
})

describe('failure handling', () => {
  it('claims and sends nothing while email is switched off', async () => {
    const w = world({ employees: [person('a')] })
    const result = await runRightToWorkDaily(deps(w, { suspensionReason: () => 'all_email' }))
    expect(result.suspended).toBe('all_email')
    expect(sendEmail).not.toHaveBeenCalled()
    expect(w.notices).toHaveLength(0)
  })

  it('releases the claim when the provider refuses, so the next run tries again, and counts a failure', async () => {
    const w = world({ employees: [person('a')] })
    sendEmail.mockResolvedValueOnce({ success: false, error: 'bad key', code: 'email_sign_in_failed' })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.failed).toBe(1)
    expect(w.notices).toHaveLength(0)
    const next = await runRightToWorkDaily(deps(w))
    expect(next.missingEmailSent).toBe(true)
  })

  it('releases the claim without counting a failure when a kill switch answers at send time', async () => {
    const w = world({ employees: [person('a')] })
    sendEmail.mockResolvedValueOnce({ success: false, error: 'off', code: 'email_suspended' })
    const result = await runRightToWorkDaily(deps(w))
    expect(result.failed).toBe(0)
    expect(w.notices).toHaveLength(0)
  })

  it('keeps the claim and never resends when the send throws', async () => {
    const w = world({ employees: [person('a')] })
    sendEmail.mockRejectedValueOnce(new Error('socket hang up'))
    const result = await runRightToWorkDaily(deps(w))
    expect(result.uncertain).toBe(1)
    expect(w.notices[0].status).toBe('uncertain')
    await runRightToWorkDaily(deps(w))
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  it('does not send when the ledger cannot be written', async () => {
    const w = world({ employees: [person('a')], failNoticeInsert: true })
    const result = await runRightToWorkDaily(deps(w))
    expect(sendEmail).not.toHaveBeenCalled()
    expect(result.failed).toBe(1)
  })

  it('throws when staff cannot be read, so the cron alerts rather than reporting an empty list', async () => {
    const admin = { from: () => ({ select: () => ({ in: async () => ({ data: null, error: { message: 'boom' } }) }) }) } as never
    await expect(runRightToWorkDaily({ ...deps(world()), admin: () => admin })).rejects.toThrow('Could not read employees')
  })
})
