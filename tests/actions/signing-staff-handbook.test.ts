// @vitest-environment node
// Sending the staff handbook and the alcohol sales authorisation, and issuing the handbook with
// the staff agreement. The DPS rule: only Billy's own login may send an authorisation.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  user: vi.fn(),
  canSend: vi.fn(),
  canView: vi.fn(),
  loadAgreement: vi.fn(),
  loadAlcohol: vi.fn(),
  prepare: vi.fn(),
  createRequest: vi.fn(),
  audit: vi.fn(),
  issueHandbook: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.audit }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/staff', () => ({
  getSigningStaffUser: mocks.user,
  canSendSigningKind: mocks.canSend,
  canViewSigningKind: mocks.canView,
}))
vi.mock('@/lib/signing/documents/worker-agreement', () => ({ loadWorkerAgreement: mocks.loadAgreement }))
vi.mock('@/lib/signing/documents/worker-agreement-slots', () => ({
  applyWorkerAgreementSigningSlots: () => ({ html: '<p>slotted</p>', slots: {} }),
}))
vi.mock('@/lib/signing/alcohol-authorisation', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/signing/alcohol-authorisation')>()
  return { ...original, loadAlcoholAuthorisation: mocks.loadAlcohol }
})
vi.mock('@/lib/signing/prepare', () => ({ prepareSigningDocument: mocks.prepare }))
vi.mock('@/lib/signing/service', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/signing/service')>()
  return { ...original, createSigningRequest: mocks.createRequest }
})
// The handbook's own build and send is covered in staff-handbook-annual.test.ts; here it is the
// action around it that is tested.
vi.mock('@/lib/signing/staff-handbook', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/signing/staff-handbook')>()
  return { ...original, issueStaffHandbook: mocks.issueHandbook }
})

import { sendAlcoholSalesAuthorisation, sendEmploymentAgreement, sendStaffHandbook } from '@/app/actions/signing-staff'
import { DPS_ONLY_MESSAGE } from '@/lib/signing/dps'

const ADULT = '11111111-1111-4111-8111-111111111111'
const NO_EMAIL = '33333333-3333-4333-8333-333333333333'
const LEFT = '44444444-4444-4444-8444-444444444444'
const BILLY = { id: '99999999-9999-4999-8999-999999999999', email: 'Billy@OrangeJelly.co.uk ', name: 'Billy Summers', position: 'Designated Premises Supervisor' }
const PETER = { id: '88888888-8888-4888-8888-888888888888', email: 'peter@orangejelly.co.uk', name: 'Peter Pitcher', position: 'Owner' }
const SENT = {
  documentId: 'doc-new',
  version: 1,
  deliveries: [{ partyId: 'p1', name: 'Sam Example', email: 'sam@example.com', email_status: 'sent' }],
}

let db: FakeDb

function seed(documents: Array<{ status: string; kind: string }> = []): void {
  db = createFakeDb({
    employees: [
      { id: 'a', employee_id: ADULT, first_name: 'Sam', last_name: 'Example', email_address: 'sam@example.com', date_of_birth: '1990-05-01', status: 'Active' },
      { id: 'n', employee_id: NO_EMAIL, first_name: 'No', last_name: 'Email', email_address: null, date_of_birth: '1990-05-01', status: 'Active' },
      { id: 'd', employee_id: LEFT, first_name: 'Former', last_name: 'Person', email_address: 'f@example.com', date_of_birth: '1980-01-01', status: 'Former' },
    ],
    employee_onboarding_checklist: [],
    signing_documents: documents.map((document, index) => ({
      id: `doc-${index}`, subject_type: 'employee', subject_id: ADULT, kind: document.kind, status: document.status,
    })),
  })
  mocks.client = db.client
}

beforeEach(() => {
  vi.clearAllMocks()
  seed()
  mocks.user.mockResolvedValue(BILLY)
  mocks.canSend.mockResolvedValue(true)
  mocks.canView.mockResolvedValue(true)
  mocks.audit.mockResolvedValue(undefined)
  mocks.loadAlcohol.mockResolvedValue({ html: '<p>authorisation</p>', agreementDate: '2026-12-11', missing: [] })
  mocks.loadAgreement.mockResolvedValue({
    html: '<p>agreement</p>', agreementDate: '2026-12-11', age: 30, missing: [], includesYoungWorkerSchedule: false,
  })
  mocks.prepare.mockResolvedValue({ pdf: Buffer.from('%PDF'), render: { html: '<p>x</p>', profile: 'a4_css_page', slots: {}, hasInitials: false } })
  mocks.createRequest.mockResolvedValue(SENT)
  mocks.issueHandbook.mockResolvedValue({ status: 'sent', result: SENT })
})

describe('sending the alcohol sales authorisation (the DPS rule)', () => {
  it('lets Billy send it, whatever the case of his email, as the business signatory', async () => {
    const result = await sendAlcoholSalesAuthorisation({ employeeId: ADULT })
    expect(result.success).toBe(true)
    const request = mocks.createRequest.mock.calls[0][0]
    expect(request).toMatchObject({ kind: 'alcohol_sales_authorisation', subjectId: ADULT, createdBy: BILLY.id, createdByName: 'Billy Summers' })
    expect(request.parties).toEqual([
      { role: 'worker', name: 'Sam Example', email: 'sam@example.com', employeeId: ADULT, identityCheck: 'date_of_birth' },
    ])
    expect(mocks.prepare.mock.calls[0][0]).toMatchObject({ mode: 'sign', sender: { name: 'Billy Summers' } })
  })

  it('refuses Peter, and anyone with no email, with the DPS message, and sends nothing', async () => {
    mocks.user.mockResolvedValueOnce(PETER)
    expect(await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).toEqual({ error: DPS_ONLY_MESSAGE })
    mocks.user.mockResolvedValueOnce({ ...PETER, email: null })
    expect(await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).toEqual({ error: DPS_ONLY_MESSAGE })
    expect(DPS_ONLY_MESSAGE).toBe(
      'Only the Designated Premises Supervisor (Billy Summers) can issue an alcohol sales authorisation. Ask Billy to send it from his own login.'
    )
    expect(mocks.createRequest).not.toHaveBeenCalled()
    expect(mocks.prepare).not.toHaveBeenCalled()
  })

  it('needs a signed-in member of staff with permission', async () => {
    mocks.user.mockResolvedValueOnce(null)
    expect(await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).toEqual({ error: 'Unauthorized' })
    mocks.canSend.mockResolvedValueOnce(false)
    expect(await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).toEqual({ error: 'Insufficient permissions' })
  })

  it('refuses a leaver and someone with no email', async () => {
    expect((await sendAlcoholSalesAuthorisation({ employeeId: LEFT })).error).toContain('has left')
    expect((await sendAlcoholSalesAuthorisation({ employeeId: NO_EMAIL })).error).toContain('no email address')
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it.each([
    ['sent', 'waiting to be signed'],
    ['part_signed', 'waiting to be signed'],
    ['completed', 'already been signed'],
  ])('allows one per worker: refuses a second while one is %s', async (status, wording) => {
    seed([{ status, kind: 'alcohol_sales_authorisation' }])
    expect((await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).error).toContain(wording)
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it('sends again after a declined or voided one, and when the text needs a name it lacks it says what to add', async () => {
    seed([{ status: 'declined', kind: 'alcohol_sales_authorisation' }, { status: 'voided', kind: 'alcohol_sales_authorisation' }])
    expect((await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).success).toBe(true)
    mocks.loadAlcohol.mockResolvedValue({ html: '', agreementDate: '2026-12-11', missing: ['full name'] })
    seed()
    expect((await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).error).toContain('full name')
  })

  it('does not depend on age: an under-18 worker is sent one like anyone else', async () => {
    db = createFakeDb({
      employees: [{ id: 'y', employee_id: ADULT, first_name: 'Jamie', last_name: 'Lee', email_address: 'j@example.com', date_of_birth: '2009-06-01', status: 'Active' }],
      signing_documents: [],
    })
    mocks.client = db.client
    expect((await sendAlcoholSalesAuthorisation({ employeeId: ADULT })).success).toBe(true)
  })

  it('reports a failure to create the request and does not claim it was sent', async () => {
    mocks.createRequest.mockRejectedValue(new Error('storage down'))
    const result = await sendAlcoholSalesAuthorisation({ employeeId: ADULT })
    expect(result.success).toBeUndefined()
    expect(result.error).toBeTruthy()
  })
})

describe('sending the staff handbook from the Signing tab', () => {
  it('sends it as the signed-in manager', async () => {
    const result = await sendStaffHandbook({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(mocks.issueHandbook).toHaveBeenCalledWith(
      expect.objectContaining({ sender: { id: BILLY.id, name: 'Billy Summers', position: 'Designated Premises Supervisor' } })
    )
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'send', resource_type: 'signing_document' }))
  })

  it('refuses a leaver, and while one is already waiting (the guard is in the shared send)', async () => {
    expect((await sendStaffHandbook({ employeeId: LEFT })).error).toContain('has left')
    mocks.issueHandbook.mockResolvedValue({ status: 'skipped', reason: 'open' })
    expect((await sendStaffHandbook({ employeeId: ADULT })).error).toContain('waiting to be confirmed')
  })

  it('needs permission', async () => {
    mocks.canSend.mockResolvedValueOnce(false)
    expect(await sendStaffHandbook({ employeeId: ADULT })).toEqual({ error: 'Insufficient permissions' })
    expect(mocks.issueHandbook).not.toHaveBeenCalled()
  })

  it('says so when there is no email, so the manager uses Sign in Person', async () => {
    mocks.issueHandbook.mockResolvedValue({
      status: 'sent',
      result: { ...SENT, deliveries: [{ partyId: 'p1', name: 'No Email', email: null, email_status: 'none' }] },
    })
    const result = await sendStaffHandbook({ employeeId: NO_EMAIL })
    expect(result.success).toBe(true)
    expect(result.deliveryWarning).toContain('Sign in Person')
  })
})

describe('issuing the handbook with the staff agreement (new starters)', () => {
  it('sends the handbook after the agreement, only if none is out or sent this year', async () => {
    const result = await sendEmploymentAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(result).not.toHaveProperty('handbookWarning')
    expect(mocks.issueHandbook).toHaveBeenCalledWith(expect.objectContaining({ onlyIfNone: true, sender: expect.objectContaining({ id: BILLY.id }) }))
    expect(mocks.createRequest.mock.calls[0][0].kind).toBe('employment_agreement')
  })

  it('stays quiet when the handbook is skipped, because one is already out or sent this year', async () => {
    mocks.issueHandbook.mockResolvedValue({ status: 'skipped', reason: 'already_this_year' })
    const result = await sendEmploymentAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(result).not.toHaveProperty('handbookWarning')
  })

  it('a handbook that fails to send never undoes the agreement: the manager gets a warning', async () => {
    mocks.issueHandbook.mockRejectedValue(new Error('render failed'))
    const result = await sendEmploymentAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(result.data?.documentId).toBe('doc-new')
    expect(result.handbookWarning).toContain('staff handbook could not be sent')
  })

  it('warns when the handbook went but the link email did not', async () => {
    mocks.issueHandbook.mockResolvedValue({
      status: 'sent',
      result: { ...SENT, deliveries: [{ partyId: 'p1', name: 'Sam', email: null, email_status: 'none' }] },
    })
    const result = await sendEmploymentAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(result.handbookWarning).toMatch(/^Staff handbook: .*Sign in Person/)
  })

  it('warns, and still sends the agreement, when the sender may not send handbooks', async () => {
    mocks.canSend.mockImplementation(async (kind: string) => kind !== 'staff_handbook')
    const result = await sendEmploymentAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(result.handbookWarning).toContain('cannot send the staff handbook')
    expect(mocks.issueHandbook).not.toHaveBeenCalled()
  })

  it('does not send a handbook when the agreement itself was refused', async () => {
    const result = await sendEmploymentAgreement({ employeeId: LEFT })
    expect(result.error).toContain('has left')
    expect(mocks.issueHandbook).not.toHaveBeenCalled()
  })
})
