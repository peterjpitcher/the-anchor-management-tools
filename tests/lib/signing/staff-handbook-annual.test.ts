// @vitest-environment node
// The 1 January staff handbook job: the London date gate, once per London year per person,
// voided documents not counted, batching, no automatic retry, a visible alert on failure, and
// idempotent when run twice. Run under both zones (npm test and npm run test:utc).
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  issue: vi.fn(),
  alert: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/cron/run-recorder', () => ({ withCronRun: (_name: string, handler: unknown) => handler }))
vi.mock('@/lib/signing/staff-handbook', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/signing/staff-handbook')>()
  return { ...original, issueStaffHandbook: mocks.issue }
})

import { GET, maxDuration } from '@/app/api/cron/staff-handbook-annual/route'
import { HANDBOOK_BATCH_SIZE, isLondonNewYearsDay, runStaffHandbookAnnual } from '@/lib/signing/staff-handbook-annual'
import { londonYearBounds } from '@/lib/signing/staff-handbook'

const NEW_YEAR = new Date('2027-01-01T09:00:00Z')
const SENT_OK = { status: 'sent', result: { documentId: 'd', version: 1, deliveries: [{ partyId: 'p', name: 'x', email: 'x@example.com', email_status: 'sent' }] } }

function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}
function person(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `e${n}`, employee_id: id(n), first_name: `First${n}`, last_name: `Last${n}`, email_address: `p${n}@example.com`, date_of_birth: '1990-01-01', status: 'Active', employment_end_date: null, ...extra }
}

let db: FakeDb
function seed(employees: Array<Record<string, unknown>>, documents: Array<Record<string, unknown>> = []): void {
  db = createFakeDb({
    employees,
    signing_documents: documents.map((document, index) => ({ id: `doc-${index}`, subject_type: 'employee', kind: 'staff_handbook', ...document })),
  })
  mocks.client = db.client
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.CRON_SECRET = 'test-secret'
  mocks.alert.mockResolvedValue(true)
  // A send records its document, as the real one does, so a second run can see it.
  mocks.issue.mockImplementation(async ({ employee }: { employee: { employee_id: string } }) => {
    await (mocks.client as FakeDb['client']).from('signing_documents').insert({
      id: `new-${employee.employee_id}`, subject_type: 'employee', subject_id: employee.employee_id, kind: 'staff_handbook', status: 'sent', created_at: NEW_YEAR.toISOString(),
    })
    return SENT_OK
  })
})

describe('the date gate', () => {
  it('acts on 1 January, London time, and on no other day', async () => {
    seed([person(1)])
    expect(isLondonNewYearsDay(NEW_YEAR)).toBe(true)
    // 23:30 UTC on 31 December is still 31 December in London.
    expect(isLondonNewYearsDay(new Date('2026-12-31T23:30:00Z'))).toBe(false)
    expect(isLondonNewYearsDay(new Date('2027-01-02T09:00:00Z'))).toBe(false)
    const idle = await runStaffHandbookAnnual({ now: new Date('2027-01-02T09:00:00Z') })
    expect(idle).toMatchObject({ ran: false, sent: 0 })
    expect(mocks.issue).not.toHaveBeenCalled()
    const ran = await runStaffHandbookAnnual({ now: NEW_YEAR })
    expect(ran).toMatchObject({ ran: true, sent: 1 })
  })

  it('runs on any date when forced, and the route reads force only after the secret is checked', async () => {
    seed([person(1)])
    const denied = await GET(new NextRequest('https://app.test/api/cron/staff-handbook-annual?force=1'))
    expect(denied.status).toBe(401)
    expect(mocks.issue).not.toHaveBeenCalled()
    const wrong = await GET(new NextRequest('https://app.test/api/cron/staff-handbook-annual?force=1', { headers: { authorization: 'Bearer nope' } }))
    expect(wrong.status).toBe(401)
    expect(mocks.issue).not.toHaveBeenCalled()
  })
})

describe('who is sent one', () => {
  it('sends to current staff with an email, and skips leavers and people with no address', async () => {
    seed([
      person(1),
      person(2, { email_address: null }),
      person(3, { status: 'Former' }),
      person(4, { status: 'Started Separation', employment_end_date: '2026-12-20' }),
      person(5, { status: 'Started Separation', employment_end_date: '2027-01-10' }),
    ])
    const run = await runStaffHandbookAnnual({ now: NEW_YEAR })
    expect(run).toMatchObject({ considered: 3, sent: 2, noEmail: 1, failed: 0, notAttempted: 0 })
    const sentTo = mocks.issue.mock.calls.map((call) => call[0].employee.employee_id).sort()
    expect(sentTo).toEqual([id(1), id(5)])
    expect(mocks.issue.mock.calls[0][0]).toMatchObject({ sender: null, onlyIfNone: true, replaceEarlierOpen: true })
    expect(mocks.alert).not.toHaveBeenCalled()
  })

  it('counts a handbook created this London year, in any state but voided, and ignores the rest', async () => {
    const { start } = londonYearBounds(2027)
    seed(
      [person(1), person(2), person(3), person(4), person(5), person(6)],
      [
        { subject_id: id(1), status: 'completed', created_at: '2027-01-01T08:00:00Z' },
        { subject_id: id(2), status: 'sent', created_at: '2027-01-01T08:00:00Z' },
        { subject_id: id(3), status: 'voided', created_at: '2027-01-01T08:00:00Z' },
        // Last year's, even if signed, does not stop this year's.
        { subject_id: id(4), status: 'completed', created_at: '2026-01-01T09:00:00Z' },
        // 23:30 UTC on 31 December is last year in London; the first second of the new year is this year.
        { subject_id: id(5), status: 'completed', created_at: '2026-12-31T23:30:00Z' },
        { subject_id: id(6), status: 'declined', created_at: start },
      ]
    )
    const run = await runStaffHandbookAnnual({ now: NEW_YEAR })
    expect(run).toMatchObject({ alreadyHave: 3, sent: 3 })
    expect(mocks.issue.mock.calls.map((call) => call[0].employee.employee_id).sort()).toEqual([id(3), id(4), id(5)])
  })

  it('is idempotent: a second run sends nothing', async () => {
    seed([person(1), person(2), person(3)])
    expect((await runStaffHandbookAnnual({ now: NEW_YEAR })).sent).toBe(3)
    mocks.issue.mockClear()
    const again = await runStaffHandbookAnnual({ now: NEW_YEAR })
    expect(again).toMatchObject({ sent: 0, alreadyHave: 3 })
    expect(mocks.issue).not.toHaveBeenCalled()
  })

  it('stops a shared read failing from reading as "nobody has one": the run fails before sending anything', async () => {
    seed([person(1)])
    ;(mocks.client as FakeDb['client']).from = () => { throw new Error('db down') }
    await expect(runStaffHandbookAnnual({ now: NEW_YEAR })).rejects.toThrow(/Could not read who to send/)
    expect(mocks.issue).not.toHaveBeenCalled()
  })
})

describe('batching, failures and the alert', () => {
  it('sends everyone in batches, one at a time', async () => {
    const count = HANDBOOK_BATCH_SIZE * 2 + 3
    seed(Array.from({ length: count }, (_, index) => person(index + 1)))
    let active = 0
    let overlapped = false
    mocks.issue.mockImplementation(async () => {
      active += 1
      overlapped = overlapped || active > 1
      await Promise.resolve()
      active -= 1
      return SENT_OK
    })
    const run = await runStaffHandbookAnnual({ now: NEW_YEAR })
    expect(run.sent).toBe(count)
    expect(overlapped).toBe(false)
  })

  it('collects failures without retrying, carries on, and raises the alert with counts and ids only', async () => {
    seed([person(1), person(2), person(3), person(4)])
    mocks.issue.mockImplementation(async ({ employee }: { employee: { employee_id: string } }) => {
      if (employee.employee_id === id(2)) throw new Error('render failed')
      if (employee.employee_id === id(3)) {
        return { status: 'sent', result: { documentId: 'd', version: 1, deliveries: [{ partyId: 'p', name: 'x', email: 'x@example.com', email_status: 'failed', uncertain: false }] } }
      }
      return SENT_OK
    })
    const run = await runStaffHandbookAnnual({ now: NEW_YEAR })
    expect(run).toMatchObject({ sent: 2, failed: 2, notAttempted: 0 })
    // No automatic retry: each person was tried once.
    expect(mocks.issue).toHaveBeenCalledTimes(4)
    expect(mocks.alert).toHaveBeenCalledTimes(1)
    const [name, error, context] = mocks.alert.mock.calls[0]
    expect(name).toBe('staff-handbook-annual')
    expect((error as Error).message).toContain('?force=1')
    expect((error as Error).message).toContain('Send New Link')
    expect(context).toMatchObject({ sent: 2, failed: 2 })
    expect(JSON.stringify(context)).not.toMatch(/example\.com|First\d/)
  })

  it('counts a switched-off email as suspended, not as a failure, and does not alert', async () => {
    seed([person(1)])
    mocks.issue.mockResolvedValue({ status: 'sent', result: { documentId: 'd', version: 1, deliveries: [{ partyId: 'p', name: 'x', email: 'x@example.com', email_status: 'failed', code: 'email_suspended', uncertain: false }] } })
    const run = await runStaffHandbookAnnual({ now: NEW_YEAR })
    expect(run).toMatchObject({ suspended: 1, failed: 0, sent: 0 })
    expect(mocks.alert).not.toHaveBeenCalled()
  })

  it('leaves what it ran out of time for as not attempted, and says so in the alert', async () => {
    seed([person(1), person(2), person(3)])
    const run = await runStaffHandbookAnnual({ now: NEW_YEAR, timeBudgetMs: -1 })
    expect(run).toMatchObject({ sent: 0, notAttempted: 3 })
    expect(mocks.issue).not.toHaveBeenCalled()
    expect(mocks.alert).toHaveBeenCalledTimes(1)
  })
})

describe('the route', () => {
  const authed = (query = ''): NextRequest =>
    new NextRequest(`https://app.test/api/cron/staff-handbook-annual${query}`, { headers: { authorization: 'Bearer test-secret' } })

  it('allows five minutes, like the other jobs that render PDFs', () => {
    expect(maxDuration).toBe(300)
  })

  it('does nothing outside 1 January and answers 200 with counts only; force runs it', async () => {
    seed([person(1)])
    // Pinned, so the test does not depend on the day it runs.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-06-01T09:00:00Z') })
    const idle = await GET(authed())
    vi.useRealTimers()
    const idleBody = await idle.json()
    expect(idle.status).toBe(200)
    expect(idleBody).toMatchObject({ ran: false, sent: 0 })
    const forced = await GET(authed('?force=1'))
    const body = await forced.json()
    expect(forced.status).toBe(200)
    expect(body).toMatchObject({ ran: true, sent: 1, success: true })
    expect(JSON.stringify(body)).not.toContain('example.com')
  })

  it('answers 207 when some failed, and 500 when it could not read who to send to', async () => {
    seed([person(1)])
    mocks.issue.mockRejectedValue(new Error('boom'))
    const partial = await GET(authed('?force=1'))
    expect(partial.status).toBe(207)
    expect((await partial.json()).failedItems).toBe(1)
    ;(mocks.client as FakeDb['client']).from = () => { throw new Error('db down') }
    const broken = await GET(authed('?force=1'))
    expect(broken.status).toBe(500)
  })
})
