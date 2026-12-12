// @vitest-environment node
// The 18th birthday job: on the London date only, 29 February on 28 February, leavers and under
// 18s skipped, idempotent, a pay notice only when the rate changes, blocked items told to manager@.
// Run under both zones (npm test and npm run test:utc).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  adult: vi.fn(),
  pay: vi.fn(),
  notice: vi.fn(),
  automationFrom: '2099-01-01',
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/new-starter', () => ({
  issueAdultDocuments: mocks.adult,
  // After the test dates by default, so only the day itself is looked at; the catch-up tests move it back.
  get NEW_STARTER_AUTOMATION_FROM() {
    return mocks.automationFrom
  },
}))
vi.mock('@/lib/signing/pay-change', () => ({ runPayChangeNotices: mocks.pay }))
vi.mock('@/lib/signing/staff-notices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/signing/staff-notices')>()),
  sendManagerNotice: mocks.notice,
}))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))

import { runEighteenthBirthdays } from '@/lib/signing/staff-birthdays'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const NOW = new Date('2026-12-13T09:45:00Z')

let db: FakeDb
function seed(rows: Array<Record<string, unknown>>): void {
  db = createFakeDb({
    employees: rows.map((row, index) => ({
      id: `e${index}`, first_name: 'Sam', last_name: 'Example', preferred_name: null, email_address: 'sam@example.com', status: 'Active', employment_end_date: null, ...row,
    })),
  })
  mocks.client = db.client
}
const SENT_BOTH = { results: [{ kind: 'working_time_opt_out', outcome: 'sent' }, { kind: 'alcohol_sales_authorisation', outcome: 'sent' }], problems: [] }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.automationFrom = '2099-01-01'
  mocks.adult.mockResolvedValue(SENT_BOTH)
  mocks.pay.mockResolvedValue({ sent: 0, errors: [] })
  mocks.notice.mockResolvedValue({ sent: true, duplicate: false })
})

describe('runEighteenthBirthdays', () => {
  it('acts on someone turning 18 today and on nobody else', async () => {
    seed([
      { employee_id: A, date_of_birth: '2008-12-13' }, // 18 today
      { employee_id: B, date_of_birth: '2008-12-14' }, // 18 tomorrow
      { employee_id: C, date_of_birth: '2008-12-12' }, // 18 yesterday
    ])
    const run = await runEighteenthBirthdays({ now: NOW })
    expect(run.turning).toBe(1)
    expect(mocks.adult).toHaveBeenCalledTimes(1)
    expect(mocks.adult.mock.calls[0][0].employee_id).toBe(A)
    expect(mocks.adult.mock.calls[0][1]).toMatchObject({ trigger: 'eighteenth_birthday', today: '2026-12-13' })
    expect(run.documentsSent).toBe(2)
  })

  it('counts a 29 February birthday on 28 February in a year with no 29 February', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-02-29' }])
    expect((await runEighteenthBirthdays({ now: new Date('2026-02-27T09:45:00Z') })).turning).toBe(0)
    expect((await runEighteenthBirthdays({ now: new Date('2026-02-28T09:45:00Z') })).turning).toBe(1)
    expect((await runEighteenthBirthdays({ now: new Date('2026-03-01T09:45:00Z') })).turning).toBe(0)
  })

  it('uses the London date, not the server date, near midnight', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-06-30' }])
    // 23:30 UTC on 29 June is already 30 June in London (BST).
    expect((await runEighteenthBirthdays({ now: new Date('2026-06-29T23:30:00Z') })).turning).toBe(1)
    expect((await runEighteenthBirthdays({ now: new Date('2026-06-29T22:30:00Z') })).turning).toBe(0)
  })

  it('skips leavers and people past their last working day', async () => {
    seed([
      { employee_id: A, date_of_birth: '2008-12-13', status: 'Former' },
      { employee_id: B, date_of_birth: '2008-12-13', status: 'Started Separation', employment_end_date: '2026-12-01' },
      { employee_id: C, date_of_birth: '2008-12-13', status: 'Started Separation', employment_end_date: '2026-12-20' },
    ])
    const run = await runEighteenthBirthdays({ now: NOW })
    expect(run.turning).toBe(1)
    expect(mocks.adult.mock.calls[0][0].employee_id).toBe(C)
  })

  it('looks further back only when asked, for a re-run after a missed day', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-12-11' }])
    expect((await runEighteenthBirthdays({ now: NOW })).turning).toBe(0)
    expect((await runEighteenthBirthdays({ now: NOW, lookbackDays: 3 })).turning).toBe(1)
  })

  it('is idempotent: a second run that finds both already held sends nothing new', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-12-13' }])
    await runEighteenthBirthdays({ now: NOW })
    mocks.adult.mockResolvedValue({ results: [{ kind: 'working_time_opt_out', outcome: 'already' }, { kind: 'alcohol_sales_authorisation', outcome: 'already' }], problems: [] })
    const again = await runEighteenthBirthdays({ now: NOW })
    expect(again.documentsSent).toBe(0)
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('asks for the pay change notice for the people turning 18, and no one else', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-12-13' }, { employee_id: B, date_of_birth: '1990-01-01' }])
    mocks.pay.mockResolvedValue({ sent: 1, errors: [] })
    const run = await runEighteenthBirthdays({ now: NOW })
    expect(mocks.pay).toHaveBeenCalledWith({ now: NOW, onlyEmployeeIds: [A] })
    expect(run.payNoticesSent).toBe(1)
  })

  it('does not ask for pay notices when nobody turns 18', async () => {
    seed([{ employee_id: B, date_of_birth: '1990-01-01' }])
    await runEighteenthBirthdays({ now: NOW })
    expect(mocks.pay).not.toHaveBeenCalled()
  })

  it('tells manager@ once that day what was not sent, and to send it by hand', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-12-13' }])
    mocks.adult.mockResolvedValue({
      results: [{ kind: 'working_time_opt_out', outcome: 'sent' }, { kind: 'alcohol_sales_authorisation', outcome: 'blocked' }],
      problems: [{ document: 'Alcohol sales authorisation', fix: 'There is no email address on their record. Add one first, so they can sign it.' }],
    })
    const run = await runEighteenthBirthdays({ now: NOW })
    expect(run.blocked).toBe(1)
    expect(run.managerEmails).toBe(1)
    const call = mocks.notice.mock.calls[0][0]
    expect(call.onceKey).toBe(`eighteenth-docs:${A}:2026-12-13`)
    expect(call.email.text).toContain('turned 18 on 13 December 2026')
    expect(call.email.text).toContain(`https://management.example.test/employees/${A}`)
  })

  it('reports one person failing and still does the rest', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-12-13' }, { employee_id: B, date_of_birth: '2008-12-13' }])
    mocks.adult.mockRejectedValueOnce(new Error('database is down'))
    const run = await runEighteenthBirthdays({ now: NOW })
    expect(mocks.adult).toHaveBeenCalledTimes(2)
    expect(run.errors).toHaveLength(1)
    expect(run.errors[0]).toContain(A)
    expect(run.errors[0]).not.toContain('sam@example.com')
  })

  it('stops with an error when it cannot read who is turning 18', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-12-13' }])
    db.failNext({ table: 'employees', operation: 'select', message: 'permission denied' })
    await expect(runEighteenthBirthdays({ now: NOW })).rejects.toThrow('Could not read who is turning 18')
    expect(mocks.adult).not.toHaveBeenCalled()
  })
})

describe('runEighteenthBirthdays: the opt-out waiting for its template', () => {
  const PENDING = { results: [{ kind: 'working_time_opt_out', outcome: 'template_pending' }, { kind: 'alcohol_sales_authorisation', outcome: 'sent' }], problems: [], optOutPending: { employeeId: A, name: 'Sam Example' } }

  it('lists a person whose opt-out is held back by the template, without a per-person problem email', async () => {
    seed([{ employee_id: A, date_of_birth: '2008-12-13' }])
    mocks.adult.mockResolvedValue(PENDING)
    const run = await runEighteenthBirthdays({ now: NOW })
    expect(run.optOutPending).toEqual([{ employeeId: A, name: 'Sam Example' }])
    expect(run.blocked).toBe(0)
    expect(mocks.notice).not.toHaveBeenCalled()
    expect(run.errors).toEqual([])
  })

  it('tries again on later days for someone who turned 18 since the automation date', async () => {
    mocks.automationFrom = '2026-12-10'
    seed([
      { employee_id: A, date_of_birth: '2008-12-11' }, // 18 two days ago, after the automation date
      { employee_id: B, date_of_birth: '2008-12-09' }, // 18 before the automation date: never touched
      { employee_id: C, date_of_birth: '2008-12-13' }, // 18 today
    ])
    mocks.adult.mockResolvedValue(PENDING)
    const run = await runEighteenthBirthdays({ now: NOW })
    const asked = mocks.adult.mock.calls.map((call) => call[0].employee_id).sort()
    expect(asked).toEqual([A, C].sort())
    expect(run.turning).toBe(1)
    expect(run.optOutPending).toHaveLength(2)
  })

  it('does not touch anyone under 18, a leaver, or an adult who is not recent', async () => {
    mocks.automationFrom = '2026-12-10'
    seed([
      { employee_id: A, date_of_birth: '2009-12-11' }, // turns 18 next year
      { employee_id: B, date_of_birth: '2008-12-11', status: 'Former' },
      { employee_id: C, date_of_birth: '1990-12-11' },
    ])
    await runEighteenthBirthdays({ now: NOW })
    expect(mocks.adult).not.toHaveBeenCalled()
  })
})

