// @vitest-environment node
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN, DRAFT_ID, UPDATED, draftRow, makeFakeAdmin } from './fake-admin'

const mocks = vi.hoisted(() => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))

import { applyOwnerValues, fieldsFingerprint, signOffDraft } from '@/lib/signing/uploads/owner-signoff'
import { fieldsFingerprintInput } from '@/lib/signing/uploads/fields'
import { uploadedOwnerAgreementText } from '@/lib/signing/uploads/wording'

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const KEY = '44444444-4444-4444-8444-444444444444'
const ORIGINAL_SHA = sha('original')
const IMAGE_SHA = sha('image')
const EVIDENCE = { ip: '203.0.113.9', userAgent: 'Safari', city: 'Staines', region: 'ENG', country: 'GB' }
const F_SIG = '11111111-aaaa-4aaa-8aaa-000000000001'
const F_TEXT = '11111111-aaaa-4aaa-8aaa-000000000002'
const F_TICK = '11111111-aaaa-4aaa-8aaa-000000000003'
const F_OTHER = '11111111-aaaa-4aaa-8aaa-000000000004'

const field = (id: string, recipientKey: string, type: string, extra: Record<string, unknown> = {}) => ({
  id,
  recipientKey,
  type,
  label: null,
  required: false,
  page: 1,
  x: 0.1,
  y: 0.1,
  width: 0.2,
  height: 0.05,
  value: null,
  ...extra,
})
const fields = [
  field(F_SIG, 'owner', 'signature', { required: true }),
  field(F_TEXT, 'owner', 'text', { label: 'Company number', required: true }),
  field(F_TICK, 'owner', 'checkbox', { label: 'Read the schedule', required: false }),
  field(F_OTHER, KEY, 'signature', { required: true }),
]
const recipient = { key: KEY, name: 'Sam Signer', email: 'sam@example.com', role: 'client', signingForCompany: false, companyName: null, order: 1 }
const page = { page: 1, cropBox: { x: 0, y: 0, width: 612, height: 792 }, rotation: 0, width: 612, height: 792 }
const ready = (extra: Record<string, unknown> = {}): Record<string, unknown> =>
  draftRow({
    original_pdf_path: `signing_upload/${DRAFT_ID}/33333333-3333-4333-8333-333333333333/original.pdf`,
    original_sha256: ORIGINAL_SHA,
    page_count: 1,
    pages: [page],
    recipients: [recipient],
    fields,
    ...extra,
  })
const saved = { user_id: ADMIN.userId, image_path: 'p.png', image_sha256: IMAGE_SHA, updated_at: UPDATED }

let fake: ReturnType<typeof makeFakeAdmin>
const input = (extra: Record<string, unknown> = {}) => ({
  draftId: DRAFT_ID,
  expectedUpdatedAt: UPDATED,
  userId: ADMIN.userId,
  typedName: 'Peter Pitcher',
  agreedText: uploadedOwnerAgreementText('Retainer'),
  values: { [F_TEXT]: '12345678', [F_TICK]: 'true' },
  evidence: EVIDENCE,
  ...extra,
})
const updates = (): unknown[][] => fake.calls.filter((c) => c.table === 'signing_upload_drafts' && c.method === 'update').map((c) => c.args)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  fake = makeFakeAdmin()
  mocks.createAdminClient.mockReturnValue(fake.client)
})

/** Queues the reads in the order signOffDraft makes them: the draft, then the saved signature, then the update. */
function queueReads(draft: Record<string, unknown> | null, savedRow: Record<string, unknown> | null = saved, updated?: Record<string, unknown> | null): void {
  fake.queue('signing_upload_drafts', { data: draft })
  fake.queue('signing_user_signatures', { data: savedRow })
  if (updated !== undefined) fake.queue('signing_upload_drafts', { data: updated })
}

describe('signOffDraft', () => {
  it('writes the values and the sign-off in ONE update, guarded by updated_at and unsent', async () => {
    const draft = ready()
    queueReads(draft, saved, { ...draft, owner_signed_at: 'x' })
    await signOffDraft(input())
    const all = updates()
    expect(all).toHaveLength(1)
    const patch = all[0][0] as Record<string, unknown>
    expect(Object.keys(patch).sort()).toEqual(['fields', 'owner_signature', 'owner_signed_at', 'updated_at'])
    const eqs = fake.calls.filter((c) => c.table === 'signing_upload_drafts' && c.method === 'eq').map((c) => c.args)
    expect(eqs).toContainEqual(['updated_at', UPDATED])
    expect(fake.calls.some((c) => c.method === 'is' && c.args[0] === 'sent_document_id' && c.args[1] === null)).toBe(true)
  })

  it('stores the owner values, the wording, his evidence and fingerprints of exactly what he signed', async () => {
    queueReads(ready(), saved, ready())
    await signOffDraft(input())
    const patch = updates()[0][0] as { fields: Array<Record<string, unknown>>; owner_signature: Record<string, unknown>; owner_signed_at: string }
    const byId = new Map(patch.fields.map((entry) => [entry.id as string, entry]))
    expect(byId.get(F_TEXT)?.value).toBe('12345678')
    expect(byId.get(F_TICK)?.value).toBe('true')
    expect(byId.get(F_OTHER)?.value).toBeNull()
    expect(patch.owner_signature).toMatchObject({
      typedName: 'Peter Pitcher',
      agreedText: uploadedOwnerAgreementText('Retainer'),
      ip: '203.0.113.9',
      userAgent: 'Safari',
      city: 'Staines',
      region: 'ENG',
      country: 'GB',
      signatureImageSha256: IMAGE_SHA,
      originalSha256: ORIGINAL_SHA,
      fieldsSha256: fieldsFingerprint(patch.fields as never),
    })
    expect(patch.owner_signature.signedAt).toBe(patch.owner_signed_at)
    expect(patch.owner_signature.fieldsSha256).toBe(sha(fieldsFingerprintInput(patch.fields as never)))
  })

  it('returns the draft as it now stands', async () => {
    const draft = ready()
    queueReads(draft, saved, { ...draft, owner_signed_at: '2026-12-04T10:30:00.000Z', owner_signature: {
      signedAt: '2026-12-04T10:30:00.000Z', typedName: 'Peter Pitcher', agreedText: 'x', ip: null, userAgent: null, city: null, region: null, country: null,
      signatureImageSha256: IMAGE_SHA, originalSha256: ORIGINAL_SHA, fieldsSha256: sha('f'),
    } })
    const result = await signOffDraft(input())
    expect(result.ok && result.data.ownerSignature?.typedName).toBe('Peter Pitcher')
  })

  it.each([['', 'empty'], ['A', 'one letter'], ['12345', 'no letters'], ['x'.repeat(130), 'too long']])('refuses a typed name that is %s (%s)', async (typedName) => {
    queueReads(ready())
    const result = await signOffDraft(input({ typedName }))
    expect(result).toMatchObject({ ok: false })
    expect(updates()).toHaveLength(0)
  })

  it('collapses stray spaces in the typed name', async () => {
    queueReads(ready(), saved, ready())
    await signOffDraft(input({ typedName: '  Peter   Pitcher ' }))
    expect((updates()[0][0] as { owner_signature: { typedName: string } }).owner_signature.typedName).toBe('Peter Pitcher')
  })

  it('refuses wording that is not the exact agreement text', async () => {
    queueReads(ready())
    const result = await signOffDraft(input({ agreedText: 'I agree.' }))
    expect(result).toMatchObject({ ok: false, code: 'stale' })
    expect(updates()).toHaveLength(0)
  })

  it('refuses wording for an old title', async () => {
    queueReads(ready({ title: 'Renamed' }))
    expect((await signOffDraft(input())).ok).toBe(false)
    expect(updates()).toHaveLength(0)
  })

  it('refuses when he has a signature field and no saved image', async () => {
    queueReads(ready(), null)
    expect(await signOffDraft(input())).toMatchObject({ ok: false, code: 'no_saved_signature' })
    expect(updates()).toHaveLength(0)
  })

  it('does not need a saved image when he has no signature field, and records none', async () => {
    const without = fields.filter((entry) => entry.id !== F_SIG)
    queueReads(ready({ fields: without }), null, ready({ fields: without }))
    const result = await signOffDraft(input())
    expect(result.ok).toBe(true)
    expect((updates()[0][0] as { owner_signature: { signatureImageSha256: unknown } }).owner_signature.signatureImageSha256).toBeNull()
  })

  it('refuses a required text field left empty', async () => {
    queueReads(ready())
    const result = await signOffDraft(input({ values: { [F_TICK]: 'true' } }))
    expect(result).toMatchObject({ ok: false, code: 'invalid_fields' })
    expect(updates()).toHaveLength(0)
  })

  it('refuses a value for a field that is not his', async () => {
    queueReads(ready())
    expect(await signOffDraft(input({ values: { [F_TEXT]: 'x', [F_OTHER]: 'y' } }))).toMatchObject({ ok: false, code: 'invalid_fields' })
  })

  it('refuses a draft that has no file, no signers, or a signer without a signature field', async () => {
    queueReads(ready({ original_pdf_path: null, original_sha256: null, page_count: null }))
    expect(await signOffDraft(input())).toMatchObject({ ok: false, code: 'no_file' })
    fake = makeFakeAdmin()
    mocks.createAdminClient.mockReturnValue(fake.client)
    queueReads(ready({ recipients: [] }))
    expect(await signOffDraft(input())).toMatchObject({ ok: false, code: 'invalid_recipients' })
    fake = makeFakeAdmin()
    mocks.createAdminClient.mockReturnValue(fake.client)
    queueReads(ready({ fields: fields.filter((entry) => entry.id !== F_OTHER) }))
    expect(await signOffDraft(input())).toMatchObject({ ok: false, code: 'missing_signature_field' })
  })

  it('refuses a stale draft and a sent draft without writing', async () => {
    queueReads(ready())
    expect(await signOffDraft(input({ expectedUpdatedAt: '2026-12-04T09:00:00+00:00' }))).toMatchObject({ ok: false, code: 'stale' })
    fake = makeFakeAdmin()
    mocks.createAdminClient.mockReturnValue(fake.client)
    queueReads(ready({ sent_document_id: '99999999-9999-4999-8999-999999999999' }))
    expect(await signOffDraft(input())).toMatchObject({ ok: false, code: 'sent' })
    expect(updates()).toHaveLength(0)
  })

  it('reports a lost race as stale, or sent when it was sent meanwhile', async () => {
    queueReads(ready(), saved, null)
    fake.queue('signing_upload_drafts', { data: ready() })
    expect(await signOffDraft(input())).toMatchObject({ ok: false, code: 'stale' })

    fake = makeFakeAdmin()
    mocks.createAdminClient.mockReturnValue(fake.client)
    queueReads(ready(), saved, null)
    fake.queue('signing_upload_drafts', { data: ready({ sent_document_id: '99999999-9999-4999-8999-999999999999' }) })
    expect(await signOffDraft(input())).toMatchObject({ ok: false, code: 'sent' })
  })

  it('shows an error and records nothing when the database refuses the update', async () => {
    fake.queue('signing_upload_drafts', { data: ready() })
    fake.queue('signing_user_signatures', { data: saved })
    fake.queue('signing_upload_drafts', { error: { message: 'boom', code: 'XX000' } })
    const result = await signOffDraft(input())
    expect(result).toMatchObject({ ok: false })
    expect(!result.ok && result.message).toMatch(/nothing was saved/i)
  })

  it('shows an error when the saved signature cannot be looked up', async () => {
    fake.queue('signing_upload_drafts', { data: ready() })
    fake.queue('signing_user_signatures', { error: { message: 'boom' } })
    const result = await signOffDraft(input())
    expect(result.ok).toBe(false)
    expect(updates()).toHaveLength(0)
  })
})

describe('applyOwnerValues', () => {
  it('ticks and text become fixed values and everything else carries none', () => {
    const result = applyOwnerValues(fields as never, { [F_TEXT]: ' 123 ' })
    expect(result.ok).toBe(true)
    const next = result.ok ? result.fields : []
    expect(next.find((entry) => entry.id === F_TEXT)?.value).toBe('123')
    expect(next.find((entry) => entry.id === F_TICK)?.value).toBe('false')
    expect(next.find((entry) => entry.id === F_SIG)?.value).toBeNull()
  })

  it('refuses an over-long value and a tick that is not true or false', () => {
    expect(applyOwnerValues(fields as never, { [F_TEXT]: 'x'.repeat(501) }).ok).toBe(false)
    expect(applyOwnerValues(fields as never, { [F_TEXT]: '1', [F_TICK]: 'yes' }).ok).toBe(false)
  })

  it('refuses a required tick box left unticked', () => {
    const required = fields.map((entry) => (entry.id === F_TICK ? { ...entry, required: true } : entry))
    expect(applyOwnerValues(required as never, { [F_TEXT]: '1' }).ok).toBe(false)
    expect(applyOwnerValues(required as never, { [F_TEXT]: '1', [F_TICK]: 'true' }).ok).toBe(true)
  })

  it('the fingerprint does not depend on the order the fields are held in', () => {
    expect(fieldsFingerprint([...fields].reverse() as never)).toBe(fieldsFingerprint(fields as never))
  })
})
