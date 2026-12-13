// @vitest-environment node
// What a new starter is sent when they finish onboarding: agreement (Peter), handbook, and for
// 18 and over the 48-hour opt-out and the alcohol authorisation (Billy). Idempotent, skips what
// cannot go and says what to fix, never fails the starter, leavers skipped, kill switch respected.
// Run under both zones (npm test and npm run test:utc).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  peter: vi.fn(),
  billy: vi.fn(),
  agreement: vi.fn(),
  alcohol: vi.fn(),
  handbook: vi.fn(),
  template: vi.fn(),
  notice: vi.fn(),
  audit: vi.fn(),
  after: vi.fn(),
  pending: null as Promise<void> | null,
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/company-signatory', () => ({ getCompanySignatory: mocks.peter, getDpsSignatory: mocks.billy }))
vi.mock('@/lib/signing/issue-agreement', () => ({ issueEmploymentAgreement: mocks.agreement }))
vi.mock('@/lib/signing/issue-alcohol', () => ({ issueAlcoholAuthorisation: mocks.alcohol }))
vi.mock('@/lib/signing/staff-handbook', () => ({ issueStaffHandbook: mocks.handbook }))
vi.mock('@/lib/signing/send-template', () => ({ sendTemplateSigningRequest: mocks.template }))
vi.mock('@/lib/signing/staff-notices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/signing/staff-notices')>()),
  sendManagerNotice: mocks.notice,
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.audit }))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('next/server', () => ({ after: mocks.after }))

import {
  issueNewStarterDocuments,
  NEW_STARTER_AUTOMATION_FROM,
  runNewStarterDocuments,
  runNewStarterSweep,
  startNewStarterDocuments,
} from '@/lib/signing/new-starter'

const EMP = '11111111-1111-4111-8111-111111111111'
const PETER = { id: 'peter-id', email: 'peter@orangejelly.co.uk', name: 'Peter Pitcher', position: 'Owner' }
const BILLY = { id: 'billy-id', email: 'billy@orangejelly.co.uk', name: 'Billy Summers', position: 'Manager' }
const SENT = (documentId: string) => ({ documentId, version: 1, deliveries: [{ partyId: 'p', name: 'Sam', email: 'sam@example.com', email_status: 'sent' }] })

let db: FakeDb

// Every date is worked out from the automation date, so setting the real release date in
// new-starter.ts never breaks these tests. day(0) is the day after it, at 10:00 UTC (the same
// London date in winter and summer).
function day(offset: number): Date {
  return new Date(Date.parse(`${NEW_STARTER_AUTOMATION_FROM}T10:00:00Z`) + (offset + 1) * 86_400_000)
}
function dayIso(offset: number): string {
  return day(offset).toISOString().slice(0, 10)
}

function employee(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    employee_id: EMP, first_name: 'Sam', last_name: 'Example', preferred_name: null, email_address: 'sam@example.com',
    date_of_birth: '1990-05-01', status: 'Active', employment_end_date: null, onboarding_completed_at: `${NEW_STARTER_AUTOMATION_FROM}T09:00:00.000Z`, ...extra,
  }
}

function seed(employees: Array<Record<string, unknown>> = [employee()], documents: Array<Record<string, unknown>> = []): void {
  db = createFakeDb({
    employees: employees.map((row, index) => ({ id: `e${index}`, ...row })),
    signing_documents: documents.map((row, index) => ({ id: `d${index}`, subject_type: 'employee', ...row })),
  })
  mocks.client = db.client
}

async function insertDoc(employeeId: string, kind: string): Promise<void> {
  await (mocks.client as FakeDb['client']).from('signing_documents').insert({ id: `new-${kind}-${employeeId}`, subject_type: 'employee', subject_id: employeeId, kind, status: 'sent' })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(day(0))
  seed()
  mocks.peter.mockResolvedValue(PETER)
  mocks.billy.mockResolvedValue(BILLY)
  mocks.audit.mockResolvedValue(undefined)
  mocks.notice.mockResolvedValue({ sent: true, duplicate: false })
  mocks.pending = null
  mocks.after.mockImplementation((work: () => Promise<void>) => {
    mocks.pending = work()
  })
  mocks.agreement.mockImplementation(async ({ employee: e }: { employee: { employee_id: string } }) => {
    await insertDoc(e.employee_id, 'employment_agreement')
    return { status: 'sent', result: SENT('agreement') }
  })
  mocks.handbook.mockImplementation(async ({ employee: e }: { employee: { employee_id: string } }) => {
    await insertDoc(e.employee_id, 'staff_handbook')
    return { status: 'sent', result: SENT('handbook') }
  })
  mocks.template.mockImplementation(async ({ subjectId }: { subjectId: string }) => {
    await insertDoc(subjectId, 'working_time_opt_out')
    return SENT('optout')
  })
  mocks.alcohol.mockImplementation(async ({ employee: e }: { employee: { employee_id: string } }) => {
    await insertDoc(e.employee_id, 'alcohol_sales_authorisation')
    return { status: 'sent', result: SENT('alcohol') }
  })
})
afterEach(() => vi.useRealTimers())

function outcomes(run: { results: Array<{ kind: string; outcome: string }> }): Record<string, string> {
  return Object.fromEntries(run.results.map((item) => [item.kind, item.outcome]))
}

describe('issueNewStarterDocuments: someone 18 or over', () => {
  it('sends all four, the agreement as Peter and the alcohol authorisation as Billy', async () => {
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toEqual({
      employment_agreement: 'sent', staff_handbook: 'sent', working_time_opt_out: 'sent', alcohol_sales_authorisation: 'sent',
    })
    expect(run.problems).toEqual([])
    expect(mocks.agreement.mock.calls[0][0].sender).toBe(PETER)
    expect(mocks.alcohol.mock.calls[0][0].sender).toBe(BILLY)
    expect(mocks.template.mock.calls[0][0]).toMatchObject({ kind: 'working_time_opt_out', user: PETER, mergeValues: { worker_name: 'Sam Example' } })
    // The handbook goes with no sender: the app made it.
    expect(mocks.handbook.mock.calls[0][0]).toMatchObject({ sender: null, onlyIfNone: true })
  })

  it('reads the pay rate with the service role, not a session', async () => {
    await issueNewStarterDocuments(EMP)
    expect(mocks.agreement.mock.calls[0][0].rateClient).toBe(mocks.client)
  })

  it('is idempotent: run twice, one document each', async () => {
    await issueNewStarterDocuments(EMP)
    mocks.handbook.mockResolvedValue({ status: 'skipped', reason: 'open' })
    const second = await issueNewStarterDocuments(EMP)
    expect(outcomes(second)).toEqual({
      employment_agreement: 'already', staff_handbook: 'already', working_time_opt_out: 'already', alcohol_sales_authorisation: 'already',
    })
    expect(mocks.agreement).toHaveBeenCalledTimes(1)
    expect(mocks.template).toHaveBeenCalledTimes(1)
    expect(mocks.alcohol).toHaveBeenCalledTimes(1)
    expect(db.rows('signing_documents').filter((row) => row.kind === 'employment_agreement')).toHaveLength(1)
  })

  it('does not send again what was declined or has expired, but does after a voided one', async () => {
    seed([employee()], [
      { subject_id: EMP, kind: 'working_time_opt_out', status: 'declined' },
      { subject_id: EMP, kind: 'alcohol_sales_authorisation', status: 'expired' },
      { subject_id: EMP, kind: 'employment_agreement', status: 'voided' },
    ])
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toMatchObject({ working_time_opt_out: 'already', alcohol_sales_authorisation: 'already', employment_agreement: 'sent' })
    expect(mocks.template).not.toHaveBeenCalled()
    expect(mocks.alcohol).not.toHaveBeenCalled()
  })

  it('sends on the 18th birthday itself, and not the day before', async () => {
    seed([employee({ date_of_birth: '2008-12-13' })])
    expect(outcomes(await issueNewStarterDocuments(EMP))).toMatchObject({ working_time_opt_out: 'sent', alcohol_sales_authorisation: 'sent' })
    vi.clearAllMocks()
    seed([employee({ date_of_birth: '2008-12-14' })])
    expect(outcomes(await issueNewStarterDocuments(EMP))).toMatchObject({ working_time_opt_out: 'not_applicable', alcohol_sales_authorisation: 'not_applicable' })
  })
})

describe('issueNewStarterDocuments: under 18', () => {
  beforeEach(() => seed([employee({ date_of_birth: '2010-03-01' })]))

  it('gets no opt-out and no alcohol authorisation, and the agreement waits for a parent or guardian', async () => {
    mocks.agreement.mockResolvedValue({ status: 'refused', error: 'This worker is under 18.', missing: [], needsGuardian: true })
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toEqual({
      employment_agreement: 'blocked', staff_handbook: 'sent', working_time_opt_out: 'not_applicable', alcohol_sales_authorisation: 'not_applicable',
    })
    expect(mocks.template).not.toHaveBeenCalled()
    expect(mocks.alcohol).not.toHaveBeenCalled()
    expect(run.problems).toEqual([
      expect.objectContaining({ document: 'Worker agreement', fix: expect.stringContaining('parent or guardian') }),
    ])
  })
})

describe('issueNewStarterDocuments: under 18 with a parent or guardian on the record', () => {
  it('sends the agreement by itself and the daily retry picks one up once a manager adds them', async () => {
    seed([employee({ date_of_birth: '2010-03-01' })])
    mocks.agreement.mockResolvedValueOnce({ status: 'refused', error: 'x', missing: [], needsGuardian: true })
    const first = await runNewStarterSweep()
    expect(first.stillBlocked).toBe(1)
    expect(first.managerEmails).toBe(1)
    // The manager fills in the parent or guardian overnight; the next run sends it.
    mocks.agreement.mockImplementation(async ({ employee: person }: { employee: { employee_id: string } }) => {
      await insertDoc(person.employee_id, 'employment_agreement')
      return { status: 'sent', result: SENT('agreement') }
    })
    const second = await runNewStarterSweep({ now: day(1) })
    expect(second.stillBlocked).toBe(0)
    expect(mocks.agreement).toHaveBeenCalledTimes(2)
    expect(db.rows('signing_documents').filter((row) => row.kind === 'employment_agreement')).toHaveLength(1)
    // The opt-out and the alcohol authorisation are still never sent to an under 18.
    expect(mocks.template).not.toHaveBeenCalled()
    expect(mocks.alcohol).not.toHaveBeenCalled()
  })

  it('tells the manager where to add the parent or guardian, and that it then goes by itself', async () => {
    seed([employee({ date_of_birth: '2010-03-01' })])
    mocks.agreement.mockResolvedValue({ status: 'refused', error: 'x', missing: [], needsGuardian: true })
    await runNewStarterDocuments(EMP)
    const text = mocks.notice.mock.calls[0][0].email.text
    expect(text).toContain('parent or guardian')
    expect(text).toContain('the next morning')
    expect(text).not.toContain('Send it from their Signing tab')
  })
})

describe('issueNewStarterDocuments: what cannot go', () => {
  it('skips an agreement with blanks, still sends the rest, and names the exact fields', async () => {
    mocks.agreement.mockResolvedValue({
      status: 'refused', error: 'x', needsGuardian: false,
      missing: ['home address and post code', 'hourly rate (set it on the Pay tab)'],
    })
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toEqual({
      employment_agreement: 'blocked', staff_handbook: 'sent', working_time_opt_out: 'sent', alcohol_sales_authorisation: 'sent',
    })
    expect(run.problems).toEqual([
      { document: 'Worker agreement', fix: 'add these to their record: home address and post code; hourly rate (set it on the Pay tab).' },
    ])
  })

  it('treats a switched-off opt-out template as pending, not a problem, and still sends the alcohol authorisation', async () => {
    const { SigningError } = await import('@/lib/signing/service')
    mocks.template.mockRejectedValue(new SigningError('template_inactive', 'The "Working time opt-out" template is switched off. Check its wording and switch it on in Settings, Signing templates.'))
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toMatchObject({ working_time_opt_out: 'template_pending', alcohol_sales_authorisation: 'sent' })
    expect(run.problems).toEqual([])
    expect(run.optOutPending).toEqual({ employeeId: EMP, name: 'Sam Example' })
  })

  it('also treats an unfinished template (two gaps left) as pending', async () => {
    const { SigningError } = await import('@/lib/signing/service')
    mocks.template.mockRejectedValue(new SigningError('template_incomplete', 'The template is not finished.'))
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toMatchObject({ working_time_opt_out: 'template_pending' })
    expect(run.optOutPending).toBeDefined()
  })

  it('retries the opt-out on every daily run until the template is on, then sends it once and stops listing them', async () => {
    const { SigningError } = await import('@/lib/signing/service')
    mocks.template.mockRejectedValueOnce(new SigningError('template_inactive', 'off'))
    const first = await runNewStarterSweep()
    expect(first.optOutPending).toEqual([{ employeeId: EMP, name: 'Sam Example' }])
    expect(first.stillBlocked).toBe(0)
    expect(first.errors).toEqual([])
    // Switched on overnight: the next run sends it, and nobody is pending any more.
    mocks.template.mockImplementation(async ({ subjectId }: { subjectId: string }) => {
      await insertDoc(subjectId, 'working_time_opt_out')
      return SENT('optout')
    })
    const second = await runNewStarterSweep({ now: day(1) })
    expect(second.optOutPending).toEqual([])
    expect(mocks.template).toHaveBeenCalledTimes(2)
    // And a third run finds it held, so it is never sent twice.
    await runNewStarterSweep({ now: day(2) })
    expect(mocks.template).toHaveBeenCalledTimes(2)
  })

  it('does not send the agreement or opt-out when Peter cannot be found, and says so', async () => {
    mocks.peter.mockResolvedValue(null)
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toMatchObject({ employment_agreement: 'blocked', working_time_opt_out: 'blocked', staff_handbook: 'sent', alcohol_sales_authorisation: 'sent' })
    expect(mocks.agreement).not.toHaveBeenCalled()
    expect(mocks.template).not.toHaveBeenCalled()
    expect(run.problems.map((problem) => problem.fix)).toEqual(expect.arrayContaining([expect.stringContaining('Peter Pitcher')]))
  })

  it('does not send the alcohol authorisation when Billy cannot be found, never falling back to another sender', async () => {
    mocks.billy.mockResolvedValue(null)
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toMatchObject({ alcohol_sales_authorisation: 'blocked', working_time_opt_out: 'sent' })
    expect(mocks.alcohol).not.toHaveBeenCalled()
  })

  it('carries on when the agreement throws, and keeps provider text out of the manager email', async () => {
    mocks.agreement.mockRejectedValue(new Error('Could not store the document: secret-bucket-name'))
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run)).toMatchObject({ employment_agreement: 'failed', staff_handbook: 'sent', working_time_opt_out: 'sent', alcohol_sales_authorisation: 'sent' })
    expect(JSON.stringify(run.problems)).not.toContain('secret-bucket-name')
  })

  it('tells staff when the link email did not go, or there is no address', async () => {
    mocks.handbook.mockResolvedValue({ status: 'sent', result: { documentId: 'h', version: 1, deliveries: [{ partyId: 'p', name: 'Sam', email: null, email_status: 'none' }] } })
    mocks.agreement.mockResolvedValue({ status: 'sent', result: { documentId: 'a', version: 1, deliveries: [{ partyId: 'p', name: 'Sam', email: 'sam@example.com', email_status: 'failed', code: 'provider_error', uncertain: false }] } })
    const run = await issueNewStarterDocuments(EMP)
    expect(run.problems.map((problem) => problem.document).sort()).toEqual(['Staff handbook and privacy notice', 'Worker agreement'])
  })

  it('respects the email kill switch: a created document with no link email is suspended, not a problem', async () => {
    mocks.agreement.mockResolvedValue({ status: 'sent', result: { documentId: 'a', version: 1, deliveries: [{ partyId: 'p', name: 'Sam', email: 'sam@example.com', email_status: 'failed', code: 'email_suspended' }] } })
    const run = await issueNewStarterDocuments(EMP)
    expect(outcomes(run).employment_agreement).toBe('suspended')
    expect(run.problems).toEqual([])
  })

  it('does nothing for someone who has left, or who does not exist', async () => {
    seed([employee({ status: 'Former' })])
    expect((await issueNewStarterDocuments(EMP)).considered).toBe(false)
    seed([employee({ status: 'Started Separation', employment_end_date: '2026-12-01' })])
    expect((await issueNewStarterDocuments(EMP)).considered).toBe(false)
    seed([])
    expect((await issueNewStarterDocuments(EMP)).considered).toBe(false)
    expect(mocks.agreement).not.toHaveBeenCalled()
    expect(mocks.handbook).not.toHaveBeenCalled()
  })
})

describe('runNewStarterDocuments: the manager email', () => {
  it('emails manager@ once a day per person with the fields and the record link, only when something is blocked', async () => {
    mocks.agreement.mockResolvedValue({ status: 'refused', error: 'x', needsGuardian: false, missing: ['date of birth'] })
    const run = await runNewStarterDocuments(EMP)
    expect(run.managerEmailed).toBe(true)
    expect(mocks.notice).toHaveBeenCalledTimes(1)
    const call = mocks.notice.mock.calls[0][0]
    expect(call.onceKey).toBe(`new-starter-docs:${EMP}:${dayIso(0)}`)
    expect(call.email.subject).toBe('Documents not sent: Sam Example')
    expect(call.email.text).toContain('date of birth')
    expect(call.email.text).toContain(`https://management.example.test/employees/${EMP}`)
  })

  it('sends no email when everything went', async () => {
    const run = await runNewStarterDocuments(EMP)
    expect(run.managerEmailed).toBe(false)
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('still emails when the issue step itself fails to read, and never throws', async () => {
    db.failNext({ table: 'signing_documents', operation: 'select', message: 'connection lost' })
    const run = await runNewStarterDocuments(EMP)
    expect(run.problems[0].document).toBe('All their documents')
    expect(mocks.notice).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(mocks.notice.mock.calls[0][0].email)).not.toContain('connection lost')
  })

  it('is a new key the next London day, so a blocked person is told again but never twice in one day', async () => {
    mocks.agreement.mockResolvedValue({ status: 'refused', error: 'x', needsGuardian: false, missing: ['date of birth'] })
    await runNewStarterDocuments(EMP)
    await runNewStarterDocuments(EMP, { now: day(1) })
    const keys = mocks.notice.mock.calls.map((call) => call[0].onceKey)
    expect(keys).toEqual([`new-starter-docs:${EMP}:${dayIso(0)}`, `new-starter-docs:${EMP}:${dayIso(1)}`])
  })
})

describe('startNewStarterDocuments: never fails the starter', () => {
  it('runs after the response and sends the documents', async () => {
    await startNewStarterDocuments(EMP)
    expect(mocks.after).toHaveBeenCalledTimes(1)
    // Handed to after(): nothing has run on the starter's own request yet.
    await mocks.pending
    expect(mocks.agreement).toHaveBeenCalledTimes(1)
  })

  it('does not throw when every dependency fails, and emails manager@ instead', async () => {
    mocks.client = {
      from: () => {
        throw new Error('database is down')
      },
    }
    mocks.notice.mockClear()
    await expect(startNewStarterDocuments(EMP)).resolves.toBeUndefined()
    await mocks.pending
    expect(mocks.notice).toHaveBeenCalled()
    const email = mocks.notice.mock.calls[0][0].email
    expect(email.text).toContain('something went wrong')
    expect(email.text).toContain(`https://management.example.test/employees/${EMP}`)
    expect(JSON.stringify(email)).not.toContain('database is down')
  })

  it('does not throw even when the manager email also fails', async () => {
    mocks.client = { from: () => { throw new Error('database is down') } }
    mocks.notice.mockRejectedValue(new Error('mail is down'))
    await expect(startNewStarterDocuments(EMP)).resolves.toBeUndefined()
    await expect(mocks.pending).resolves.toBeUndefined()
  })

  it('runs the work now when there is no request to run after (a script)', async () => {
    mocks.after.mockImplementation(() => {
      throw new Error('after was called outside a request scope')
    })
    await startNewStarterDocuments(EMP)
    expect(mocks.agreement).toHaveBeenCalledTimes(1)
  })
})

describe('runNewStarterSweep: the daily retry', () => {
  const OTHER = '22222222-2222-4222-8222-222222222222'
  const OLD = '33333333-3333-4333-8333-333333333333'

  it('covers only people who finished onboarding on or after the automation date, and who still work here', async () => {
    seed([
      employee({ employee_id: EMP }),
      employee({ employee_id: OTHER, first_name: 'Left', status: 'Former' }),
      employee({ employee_id: OLD, first_name: 'Old', onboarding_completed_at: '2026-06-01T09:00:00.000Z' }),
      employee({ employee_id: '44444444-4444-4444-8444-444444444444', first_name: 'Never', onboarding_completed_at: null }),
    ])
    const run = await runNewStarterSweep()
    expect(NEW_STARTER_AUTOMATION_FROM).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(run.considered).toBe(1)
    expect(mocks.agreement).toHaveBeenCalledTimes(1)
    expect(mocks.agreement.mock.calls[0][0].employee.employee_id).toBe(EMP)
  })

  it('sends the agreement once the record is fixed, and sends nothing a second time', async () => {
    mocks.agreement.mockResolvedValueOnce({ status: 'refused', error: 'x', needsGuardian: false, missing: ['hourly rate (set it on the Pay tab)'] })
    const first = await runNewStarterSweep()
    expect(first.stillBlocked).toBe(1)
    expect(first.managerEmails).toBe(1)
    // Fixed overnight: the next morning's run sends it. The other three are already held.
    mocks.handbook.mockResolvedValue({ status: 'skipped', reason: 'open' })
    const second = await runNewStarterSweep({ now: day(1) })
    expect(second.stillBlocked).toBe(0)
    expect(second.documentsSent).toBe(1)
    expect(mocks.agreement).toHaveBeenCalledTimes(2)
    const third = await runNewStarterSweep({ now: day(2) })
    expect(third.documentsSent).toBe(0)
    expect(mocks.agreement).toHaveBeenCalledTimes(2)
  })

  it('counts a manager email that should have gone and did not as a run error, but not a kill switch', async () => {
    mocks.agreement.mockResolvedValue({ status: 'refused', error: 'x', needsGuardian: false, missing: ['date of birth'] })
    mocks.notice.mockResolvedValueOnce({ sent: false, duplicate: false, error: 'Graph is down' })
    const failed = await runNewStarterSweep()
    expect(failed.errors).toEqual([`${EMP}: manager email not sent: Graph is down`])
    mocks.notice.mockResolvedValueOnce({ sent: false, duplicate: false, suspended: true, error: 'suspended' })
    expect((await runNewStarterSweep({ now: day(1) })).errors).toEqual([])
  })

  it('leaves what it ran out of time for to tomorrow, and says so', async () => {
    const run = await runNewStarterSweep({ timeBudgetMs: -1 })
    expect(run.notAttempted).toBe(1)
    expect(mocks.agreement).not.toHaveBeenCalled()
  })

  it('stops with an error, sending nothing, when it cannot read who has finished onboarding', async () => {
    db.failNext({ table: 'employees', operation: 'select', message: 'permission denied' })
    await expect(runNewStarterSweep()).rejects.toThrow('Could not read who has finished onboarding')
    expect(mocks.agreement).not.toHaveBeenCalled()
  })
})
