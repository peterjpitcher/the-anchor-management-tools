// @vitest-environment node
// Sending the keyholder agreement: the same signer and refusals as the worker agreement, plus
// no second one while one is out or signed.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  user: vi.fn(),
  canSend: vi.fn(),
  canView: vi.fn(),
  load: vi.fn(),
  prepare: vi.fn(),
  createRequest: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.audit }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/staff', () => ({
  getSigningStaffUser: mocks.user,
  canSendSigningKind: mocks.canSend,
  canViewSigningKind: mocks.canView,
}))
vi.mock('@/lib/signing/documents/keyholder-agreement-source', () => ({ loadKeyholderAgreement: mocks.load }))
vi.mock('@/lib/signing/prepare', () => ({ prepareSigningDocument: mocks.prepare }))
vi.mock('@/lib/signing/service', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/signing/service')>()
  return { ...original, createSigningRequest: mocks.createRequest }
})

import { sendKeyholderAgreement } from '@/app/actions/signing-staff'

const ADULT = '11111111-1111-4111-8111-111111111111'
const LEFT = '44444444-4444-4444-8444-444444444444'
const STAFF = { id: '99999999-9999-4999-8999-999999999999', email: 'billy@example.test', name: 'Billy Summers', position: 'General Manager' }
const BUILT = { html: '<p>keyholder</p>', age: 36, agreementDate: '2026-12-11', missing: [] as string[] }
const RENDER = { html: '<p>slotted</p>', profile: 'a4_css_page', slots: {}, hasInitials: false }

let db: FakeDb

function seed(documents: Array<{ status: string; kind?: string }> = []): void {
  db = createFakeDb({
    employees: [
      { id: 'a', employee_id: ADULT, first_name: 'Sam', last_name: 'Example', email_address: 'sam@example.com', date_of_birth: '1990-05-01', status: 'Active', keyholder_status: true },
      { id: 'd', employee_id: LEFT, first_name: 'Former', last_name: 'Person', email_address: 'f@example.com', date_of_birth: '1980-01-01', status: 'Former' },
    ],
    signing_documents: documents.map((document, index) => ({
      id: `doc-${index}`,
      subject_type: 'employee',
      subject_id: ADULT,
      kind: document.kind ?? 'keyholder_agreement',
      status: document.status,
    })),
  })
  mocks.client = db.client
}

beforeEach(() => {
  vi.clearAllMocks()
  seed()
  mocks.user.mockResolvedValue(STAFF)
  mocks.canSend.mockResolvedValue(true)
  mocks.canView.mockResolvedValue(true)
  mocks.audit.mockResolvedValue(undefined)
  mocks.load.mockResolvedValue(BUILT)
  mocks.prepare.mockResolvedValue({ pdf: Buffer.from('%PDF'), render: RENDER })
  mocks.createRequest.mockResolvedValue({
    documentId: 'doc-new',
    version: 1,
    deliveries: [{ partyId: 'p1', name: 'Sam Example', email: 'sam@example.com', email_status: 'sent' }],
  })
})

const NOT_KEYHOLDER = '55555555-5555-4555-8555-555555555555'

describe('sending the keyholder agreement', () => {
  it('refuses someone the record does not mark as a keyholder, and sends nothing', async () => {
    db = createFakeDb({
      employees: [
        { id: 'n', employee_id: NOT_KEYHOLDER, first_name: 'Not', last_name: 'Keyholder', email_address: 'n@example.com', date_of_birth: '1990-05-01', status: 'Active', keyholder_status: false },
      ],
      signing_documents: [],
    })
    mocks.client = db.client
    const result = await sendKeyholderAgreement({ employeeId: NOT_KEYHOLDER })
    expect(result.error).toMatch(/not marked as a keyholder/)
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it('sends it as the signed-in manager, to the worker, with a date of birth check', async () => {
    const result = await sendKeyholderAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(mocks.load).toHaveBeenCalledWith(ADULT, { issuer: { name: 'Billy Summers' } })
    const request = mocks.createRequest.mock.calls[0][0]
    expect(request).toMatchObject({ kind: 'keyholder_agreement', subjectId: ADULT, createdBy: STAFF.id, createdByName: 'Billy Summers' })
    expect(request.parties).toEqual([
      { role: 'worker', name: 'Sam Example', email: 'sam@example.com', employeeId: ADULT, identityCheck: 'date_of_birth' },
    ])
    expect(mocks.prepare.mock.calls[0][0].source).toMatchObject({ profile: 'a4_css_page', hasInitials: false })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'send', resource_type: 'signing_document' }))
  })

  it('needs a signed-in member of staff with permission', async () => {
    mocks.user.mockResolvedValueOnce(null)
    expect(await sendKeyholderAgreement({ employeeId: ADULT })).toEqual({ error: 'Unauthorized' })
    mocks.canSend.mockResolvedValueOnce(false)
    expect(await sendKeyholderAgreement({ employeeId: ADULT })).toEqual({ error: 'Insufficient permissions' })
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it('refuses someone who has left', async () => {
    const result = await sendKeyholderAgreement({ employeeId: LEFT })
    expect(result.error).toContain('has left')
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it('refuses a worker under 18', async () => {
    mocks.load.mockResolvedValue({ ...BUILT, age: 17 })
    const result = await sendKeyholderAgreement({ employeeId: ADULT })
    expect(result.error).toBe('Keyholders must be 18 or over.')
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it('refuses while the agreement would print a blank, and says what to add', async () => {
    mocks.load.mockResolvedValue({ ...BUILT, age: null, missing: ['date of birth', 'home address and post code'] })
    const result = await sendKeyholderAgreement({ employeeId: ADULT })
    expect(result.error).toContain('date of birth')
    expect(result.error).toContain('home address and post code')
    expect(mocks.prepare).not.toHaveBeenCalled()
  })

  it.each([
    ['sent', 'waiting to be signed'],
    ['part_signed', 'waiting to be signed'],
    ['completed', 'already been signed'],
  ])('refuses a second one while one is %s', async (status, wording) => {
    seed([{ status }])
    const result = await sendKeyholderAgreement({ employeeId: ADULT })
    expect(result.error).toContain(wording)
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it('skips quietly, without an error, when asked to send only if none is out', async () => {
    seed([{ status: 'sent' }])
    const result = await sendKeyholderAgreement({ employeeId: ADULT, onlyIfNone: true })
    expect(result).toEqual({ success: true, skipped: true })
    expect(mocks.createRequest).not.toHaveBeenCalled()
  })

  it('sends again after a declined, voided or expired one, and ignores other kinds', async () => {
    seed([{ status: 'declined' }, { status: 'voided' }, { status: 'expired' }, { status: 'completed', kind: 'employment_agreement' }])
    const result = await sendKeyholderAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(mocks.createRequest).toHaveBeenCalledTimes(1)
  })

  it('says so when the link email did not go, so the save can warn', async () => {
    mocks.createRequest.mockResolvedValue({
      documentId: 'doc-new',
      version: 1,
      deliveries: [{ partyId: 'p1', name: 'Sam Example', email: null, email_status: 'none' }],
    })
    const result = await sendKeyholderAgreement({ employeeId: ADULT })
    expect(result.success).toBe(true)
    expect(result.deliveryWarning).toContain('Sign in Person')
  })

  it('reports a failure to create the request, and does not claim it was sent', async () => {
    mocks.createRequest.mockRejectedValue(new Error('storage down'))
    const result = await sendKeyholderAgreement({ employeeId: ADULT })
    expect(result.success).toBeUndefined()
    expect(result.error).toBeTruthy()
  })
})
