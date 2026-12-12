// @vitest-environment node
// The worker agreement core: a worker under 18 gets a parent or guardian as a second signer, taken
// from what the sender typed or else from the employee record, and is refused when neither exists.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  prepare: vi.fn(),
  create: vi.fn(),
  upsert: vi.fn(),
}))

vi.mock('@/lib/signing/documents/worker-agreement', () => ({ loadWorkerAgreement: mocks.load }))
vi.mock('@/lib/signing/documents/worker-agreement-slots', () => ({
  applyWorkerAgreementSigningSlots: (html: string) => ({ html, slots: { worker: 'worker' } }),
}))
vi.mock('@/lib/signing/prepare', () => ({ prepareSigningDocument: mocks.prepare }))
vi.mock('@/lib/signing/service', () => ({ createSigningRequest: mocks.create }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ upsert: mocks.upsert }) }),
}))

import { issueEmploymentAgreement } from '@/lib/signing/issue-agreement'
import type { StaffEmployee } from '@/lib/signing/staff-employee'

const SENDER = { id: 'peter', email: 'peter@orangejelly.co.uk', name: 'Peter Pitcher', position: 'Owner' }

function employee(extra: Partial<StaffEmployee> = {}): StaffEmployee {
  return {
    employee_id: 'emp-1', first_name: 'Sam', last_name: 'Example', preferred_name: null, email_address: 'sam@example.com',
    date_of_birth: '2010-01-01', status: 'Active', employment_end_date: null, guardian_name: null, guardian_email: null, ...extra,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.load.mockResolvedValue({ missing: [], age: 16, html: '<p>x</p>', includesYoungWorkerSchedule: true, agreementDate: '2026-12-13' })
  mocks.prepare.mockResolvedValue({ pdf: new Uint8Array([1]), render: {} })
  mocks.create.mockResolvedValue({ documentId: 'doc-1', version: 1, deliveries: [] })
  mocks.upsert.mockResolvedValue({ error: null })
})

describe('issueEmploymentAgreement for a worker under 18', () => {
  it('adds the parent or guardian from the employee record as a signer', async () => {
    const outcome = await issueEmploymentAgreement({ employee: employee({ guardian_name: 'Pat Example', guardian_email: 'pat@example.com' }), sender: SENDER })
    expect(outcome.status).toBe('sent')
    const parties = mocks.create.mock.calls[0][0].parties
    expect(parties.map((party: { role: string }) => party.role)).toEqual(['worker', 'guardian'])
    expect(parties[1]).toMatchObject({ name: 'Pat Example', email: 'pat@example.com' })
  })

  it('prefers what the sender typed over the record', async () => {
    await issueEmploymentAgreement({
      employee: employee({ guardian_name: 'Pat Example', guardian_email: 'pat@example.com' }),
      sender: SENDER,
      guardian: { name: 'Robin Example', email: 'robin@example.com' },
    })
    expect(mocks.create.mock.calls[0][0].parties[1]).toMatchObject({ name: 'Robin Example', email: 'robin@example.com' })
  })

  it('is refused, naming the need, when neither the sender nor the record has them', async () => {
    const outcome = await issueEmploymentAgreement({ employee: employee(), sender: SENDER, guardian: { name: '', email: '  ' } })
    expect(outcome).toMatchObject({ status: 'refused', needsGuardian: true })
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('is refused when only half the details are there', async () => {
    const outcome = await issueEmploymentAgreement({ employee: employee({ guardian_name: 'Pat Example' }), sender: SENDER })
    expect(outcome).toMatchObject({ status: 'refused', needsGuardian: true })
  })

  it('does not add a guardian for an adult, even if one is on the record', async () => {
    mocks.load.mockResolvedValue({ missing: [], age: 30, html: '<p>x</p>', includesYoungWorkerSchedule: false, agreementDate: '2026-12-13' })
    await issueEmploymentAgreement({ employee: employee({ date_of_birth: '1996-01-01', guardian_name: 'Pat Example', guardian_email: 'pat@example.com' }), sender: SENDER })
    expect(mocks.create.mock.calls[0][0].parties.map((party: { role: string }) => party.role)).toEqual(['worker'])
  })
})
