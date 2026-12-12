// @vitest-environment node
// The outstanding staff documents email (only when something is waiting) and the expiry notice to
// the manager mailbox. Training is not listed: it chases its own items. Run under both zones.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({ client: null as unknown, notice: vi.fn() }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/staff-notices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/signing/staff-notices')>()),
  sendManagerNotice: mocks.notice,
}))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))

import { isStaffDocumentKind, notifyManagerOfStaffExpiry, runOptOutTemplateReminder, runOutstandingStaffDocuments } from '@/lib/signing/staff-document-alerts'
import type { SigningDocumentRow } from '@/lib/signing/types'

const NOW = new Date('2026-12-14T09:45:00Z')
let db: FakeDb

function seed(documents: Array<Record<string, unknown>>, parties: Array<Record<string, unknown>> = []): void {
  db = createFakeDb({
    employees: [
      { employee_id: 'emp-1', first_name: 'Sam', last_name: 'Example', preferred_name: null },
      { employee_id: 'emp-2', first_name: 'Alex', last_name: 'Young', preferred_name: 'Lexi' },
    ],
    signing_documents: documents,
    signing_parties: parties,
  })
  mocks.client = db.client
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.notice.mockResolvedValue({ sent: true, duplicate: false })
})

describe('isStaffDocumentKind', () => {
  it('is every kind the signing job chases, and not staff training', () => {
    expect(isStaffDocumentKind('employment_agreement')).toBe(true)
    expect(isStaffDocumentKind('staff_handbook')).toBe(true)
    expect(isStaffDocumentKind('pay_change_notice')).toBe(true)
    expect(isStaffDocumentKind('policy_acknowledgement')).toBe(true)
    expect(isStaffDocumentKind('training_completion')).toBe(false)
    expect(isStaffDocumentKind('training_signoff')).toBe(false)
  })
})

describe('runOutstandingStaffDocuments', () => {
  it('sends nothing when no staff document is waiting', async () => {
    seed([
      { id: 'd1', subject_type: 'employee', subject_id: 'emp-1', kind: 'employment_agreement', status: 'completed', title: 'Agreement', sent_at: '2026-12-01T10:00:00.000Z' },
      { id: 'd2', subject_type: 'private_booking', subject_id: 'pb-1', kind: 'private_booking_contract', status: 'sent', title: 'Contract', sent_at: '2026-12-01T10:00:00.000Z' },
      { id: 'd3', subject_type: 'employee', subject_id: 'emp-1', kind: 'training_completion', status: 'sent', title: 'Allergens', sent_at: '2026-12-01T10:00:00.000Z' },
    ])
    const run = await runOutstandingStaffDocuments({ now: NOW })
    expect(run).toEqual({ londonDate: '2026-12-14', outstanding: 0, sent: false })
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('lists each waiting staff document with the person, the sent date and the last reminder, oldest first', async () => {
    seed(
      [
        { id: 'd1', subject_type: 'employee', subject_id: 'emp-2', kind: 'staff_handbook', status: 'sent', title: 'Staff handbook and privacy notice', sent_at: '2026-12-10T10:00:00.000Z' },
        { id: 'd2', subject_type: 'employee', subject_id: 'emp-1', kind: 'employment_agreement', status: 'part_signed', title: 'Zero-hours casual worker agreement', sent_at: '2026-12-01T10:00:00.000Z' },
        { id: 'd3', subject_type: 'employee', subject_id: 'emp-1', kind: 'training_completion', status: 'sent', title: 'Fire safety', sent_at: '2026-12-02T10:00:00.000Z' },
        { id: 'd4', subject_type: 'employee', subject_id: 'emp-1', kind: 'staff_handbook', status: 'expired', title: 'Old', sent_at: '2026-10-01T10:00:00.000Z' },
      ],
      [
        { id: 'p1', document_id: 'd2', last_reminded_at: '2026-12-04T09:30:00.000Z' },
        { id: 'p2', document_id: 'd2', last_reminded_at: '2026-12-08T09:30:00.000Z' },
      ]
    )
    const run = await runOutstandingStaffDocuments({ now: NOW })
    expect(run).toMatchObject({ outstanding: 2, sent: true })
    const call = mocks.notice.mock.calls[0][0]
    expect(call.onceKey).toBe('staff-docs-outstanding:2026-12-14')
    expect(call.email.subject).toBe('Staff documents outstanding: 2')
    const lines = call.email.text.split('\n').filter((line: string) => line.startsWith('- '))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('Sam Example: Zero-hours casual worker agreement. Sent 1 December 2026; last reminder 8 December 2026.')
    // The screen name, as on the employee list.
    expect(lines[1]).toContain('Lexi (Alex Young): Staff handbook and privacy notice. Sent 10 December 2026; no reminder yet.')
    expect(lines[0]).toContain('https://management.example.test/employees/emp-1')
  })

  it('reports not sent when the email did not go, so a person can see it in the run', async () => {
    seed([{ id: 'd1', subject_type: 'employee', subject_id: 'emp-1', kind: 'staff_handbook', status: 'sent', title: 'Handbook', sent_at: '2026-12-10T10:00:00.000Z' }])
    mocks.notice.mockResolvedValue({ sent: false, duplicate: false, suspended: true, error: 'Email sending is currently suspended' })
    const run = await runOutstandingStaffDocuments({ now: NOW })
    expect(run).toMatchObject({ outstanding: 1, sent: false })
  })

  it('fails the step, so the cron alerts, when the email should have gone and did not', async () => {
    seed([{ id: 'd1', subject_type: 'employee', subject_id: 'emp-1', kind: 'staff_handbook', status: 'sent', title: 'Handbook', sent_at: '2026-12-10T10:00:00.000Z' }])
    mocks.notice.mockResolvedValue({ sent: false, duplicate: false, error: 'Graph is down' })
    await expect(runOutstandingStaffDocuments({ now: NOW })).rejects.toThrow('was not sent: Graph is down')
  })

  it('stops with an error when the documents cannot be read', async () => {
    seed([])
    db.failNext({ table: 'signing_documents', operation: 'select', message: 'permission denied' })
    await expect(runOutstandingStaffDocuments({ now: NOW })).rejects.toThrow('open staff documents failed')
  })
})

describe('notifyManagerOfStaffExpiry', () => {
  const doc = (extra: Partial<SigningDocumentRow>): SigningDocumentRow =>
    ({ id: 'doc-1', subject_type: 'employee', subject_id: 'emp-1', kind: 'staff_handbook', title: 'Staff handbook and privacy notice', sent_at: '2026-11-10T10:00:00.000Z', ...extra }) as SigningDocumentRow

  it('emails the manager mailbox once for an expired staff document', async () => {
    seed([])
    expect(await notifyManagerOfStaffExpiry(doc({}))).toBe(true)
    const call = mocks.notice.mock.calls[0][0]
    expect(call.onceKey).toBe('staff-doc-expired:doc-1')
    expect(call.email.subject).toBe('Not signed in time: Staff handbook and privacy notice (Sam Example)')
  })

  it('says nothing for a document that is not a staff document', async () => {
    seed([])
    expect(await notifyManagerOfStaffExpiry(doc({ subject_type: 'private_booking' }))).toBe(true)
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('also covers staff training, which the daily list leaves out', async () => {
    seed([])
    expect(await notifyManagerOfStaffExpiry(doc({ kind: 'training_completion', title: 'Fire safety' }))).toBe(true)
    expect(mocks.notice).toHaveBeenCalledTimes(1)
  })

  it('does not count a kill switch as a failure', async () => {
    seed([])
    mocks.notice.mockResolvedValueOnce({ sent: false, duplicate: false, suspended: true, error: 'suspended' })
    expect(await notifyManagerOfStaffExpiry(doc({}))).toBe(true)
  })

  it('answers false when the email did not go, and true when it was already sent', async () => {
    seed([])
    mocks.notice.mockResolvedValueOnce({ sent: false, duplicate: false, error: 'down' })
    expect(await notifyManagerOfStaffExpiry(doc({}))).toBe(false)
    mocks.notice.mockResolvedValueOnce({ sent: false, duplicate: true })
    expect(await notifyManagerOfStaffExpiry(doc({}))).toBe(true)
  })
})

describe('runOptOutTemplateReminder', () => {
  const PEOPLE = [
    { employeeId: 'emp-2', name: 'Zoe Young' },
    { employeeId: 'emp-1', name: 'Alex Example' },
    { employeeId: 'emp-1', name: 'Alex Example' },
  ]

  it('sends nothing when nobody is waiting', async () => {
    seed([])
    expect(await runOptOutTemplateReminder({ now: NOW, people: [] })).toEqual({ pending: 0, sent: false })
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('sends one email naming each person once, once a day, linking the templates', async () => {
    seed([])
    const run = await runOptOutTemplateReminder({ now: NOW, people: PEOPLE })
    expect(run).toEqual({ pending: 2, sent: true })
    const call = mocks.notice.mock.calls[0][0]
    expect(call.onceKey).toBe('optout-template-off:2026-12-14')
    expect(call.email.text).toContain('The 48-hour opt-out template is switched off, so these people have not been offered it:')
    expect(call.email.text.indexOf('Alex Example')).toBeLessThan(call.email.text.indexOf('Zoe Young'))
    expect(call.email.text.match(/Alex Example/g)).toHaveLength(1)
    expect(call.email.text).toContain('https://management.example.test/settings/signing-templates')
    expect(call.email.text).toContain('https://management.example.test/employees/emp-1')
  })

  it('fails the step when it should have gone and did not, but not for a kill switch', async () => {
    seed([])
    mocks.notice.mockResolvedValueOnce({ sent: false, duplicate: false, error: 'Graph is down' })
    await expect(runOptOutTemplateReminder({ now: NOW, people: PEOPLE })).rejects.toThrow('was not sent: Graph is down')
    mocks.notice.mockResolvedValueOnce({ sent: false, duplicate: false, suspended: true, error: 'suspended' })
    await expect(runOptOutTemplateReminder({ now: NOW, people: PEOPLE })).resolves.toMatchObject({ sent: false })
  })
})
