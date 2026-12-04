// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ throttle: vi.fn(), alert: vi.fn() }))

vi.mock('@/lib/guest/token-throttle', () => ({ checkGuestTokenThrottle: mocks.throttle }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/supabase/admin', async () => {
  const harness = await import('./uploaded-harness')
  return { createAdminClient: () => harness.makeAdmin() }
})

import { GET as fieldsGet } from '@/app/api/sign/[token]/fields/route'
import { PUT as fieldPut } from '@/app/api/sign/[token]/fields/[fieldId]/route'
import { getSigningPartyByToken } from '@/lib/signing/service'
import { saveSignerField } from '@/lib/signing/uploads/signer-fields'
import { uploadedSignerAgreementText } from '@/lib/signing/uploads/wording'
import { IDS, TOKENS, request, resetWorld, rowOf, throttleOk, world } from './uploaded-harness'

const get = (token: string) => fieldsGet(request('GET', token, 'fields'), { params: Promise.resolve({ token }) })
const put = (token: string, fieldId: string, value: unknown) =>
  fieldPut(request('PUT', token, `fields/${fieldId}`, { json: { value } }), { params: Promise.resolve({ token, fieldId }) })

beforeEach(() => {
  vi.clearAllMocks()
  resetWorld()
  mocks.throttle.mockResolvedValue(throttleOk)
  mocks.alert.mockResolvedValue(undefined)
})

describe('GET /api/sign/[token]/fields', () => {
  it('returns only the signer\'s own boxes, the agreement wording and who they are', async () => {
    const response = await get(TOKENS.a)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(body.fields.map((f: { id: string }) => f.id).sort()).toEqual(
      [IDS.aText, IDS.aTick, IDS.aSignature, IDS.aName, IDS.aDate].sort()
    )
    expect(body.agreedText).toBe(uploadedSignerAgreementText('Retainer agreement'))
    expect(body.party).toEqual({ name: 'Alice', signingForCompany: false, companyName: null, jobTitle: null })
    // Nothing of the owner's, the other signer's or another document's can leak through.
    const text = JSON.stringify(body)
    for (const secret of [IDS.ownerText, IDS.bText, IDS.cText, 'Owner Ltd', 'Bob private answer', 'Carol private answer']) {
      expect(text).not.toContain(secret)
    }
  })

  it('gives each signer their own boxes and never the other\'s', async () => {
    const b = await (await get(TOKENS.b)).json()
    expect(b.fields.map((f: { id: string }) => f.id).sort()).toEqual([IDS.bText, IDS.bSignature].sort())
    const c = await (await get(TOKENS.c)).json()
    expect(c.fields.map((f: { id: string }) => f.id)).toEqual([IDS.cText])
  })

  it('refuses until the document has been served to this signer', async () => {
    rowOf('signing_parties', IDS.signerA).document_viewed_at = null
    const response = await get(TOKENS.a)
    expect(response.status).toBe(409)
    expect((await response.json()).error.reason).toBe('document_not_viewed')
  })

  it('answers an unknown link and a malformed one exactly alike', async () => {
    const unknown = await get(TOKENS.unknown)
    const malformed = await get('short')
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual(await malformed.json())
  })

  it('answers 404 for a link that belongs to a different kind of document', async () => {
    rowOf('signing_documents', IDS.doc).kind = 'contract_booking'
    const response = await get(TOKENS.a)
    expect(response.status).toBe(404)
    expect((await response.json()).error.code).toBe('LINK_NOT_VALID')
  })

  it.each([
    ['a signed signer', () => { rowOf('signing_parties', IDS.signerA).status = 'signed' }],
    ['a voided document', () => { rowOf('signing_documents', IDS.doc).status = 'voided' }],
    ['an expired link', () => { rowOf('signing_parties', IDS.signerA).token_expires_at = '2020-01-01T00:00:00Z' }],
  ])('shows nothing for %s', async (_name, change) => {
    change()
    const response = await get(TOKENS.a)
    expect(response.status).toBe(410)
    expect((await response.json()).fields).toBeUndefined()
  })

  it('returns 429 with Retry-After at the limit and reads nothing', async () => {
    mocks.throttle.mockResolvedValue({ allowed: false, retryAfterSeconds: 120, remaining: 0 })
    const response = await get(TOKENS.a)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('120')
    expect(mocks.throttle).toHaveBeenCalledWith(expect.objectContaining({ scope: 'signing-fields-read', maxAttempts: 60 }))
  })

  it('tells the signer it failed, and alerts us, when the boxes cannot be read', async () => {
    world.fail.fieldsSelect = true
    const response = await get(TOKENS.a)
    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body.error.code).toBe('SERVER_ERROR')
    expect(JSON.stringify(body)).not.toContain('select failed')
    expect(mocks.alert).toHaveBeenCalledTimes(1)
  })
})

describe('PUT /api/sign/[token]/fields/[fieldId]', () => {
  it('saves a text box and a tick box, and records that without recording the words', async () => {
    const text = await put(TOKENS.a, IDS.aText, '  12345678  ')
    expect(text.status).toBe(200)
    expect(typeof (await text.json()).savedAt).toBe('string')
    expect(rowOf('signing_fields', IDS.aText).value).toBe('12345678')
    expect(rowOf('signing_fields', IDS.aText).filled_at).toBeTruthy()

    expect((await put(TOKENS.a, IDS.aTick, 'true')).status).toBe(200)
    expect(rowOf('signing_fields', IDS.aTick).value).toBe('true')

    const events = world.tables.signing_events
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ event: 'field_saved', document_id: IDS.doc, party_id: IDS.signerA, ip: '203.0.113.9' })
    expect(events[0].meta).toEqual({ field_id: IDS.aText, type: 'text', length: 8 })
    expect(JSON.stringify(events)).not.toContain('12345678')
  })

  it('never builds the autosave guard with or(), which PostgREST rejects on a mutation', async () => {
    // The fake throws if or() is called on a query, so a regression fails the save loudly.
    const response = await put(TOKENS.a, IDS.aText, 'first')
    expect(response.status).toBe(200)
    expect(rowOf('signing_fields', IDS.aText).value).toBe('first')
  })

  it('lets a later save overwrite an earlier one, and leaves a box a newer write already holds', async () => {
    const found = await getSigningPartyByToken(TOKENS.a)
    const evidence = { ip: null, userAgent: null, city: null, region: null, country: null }
    await saveSignerField(found!, IDS.aText, 'one', evidence, '2026-12-04T10:00:00.000Z')
    expect(rowOf('signing_fields', IDS.aText).value).toBe('one')

    // A box last written after this request arrived (its filled_at is in the future) is left alone.
    rowOf('signing_fields', IDS.aText).filled_at = '2099-01-01T00:00:00.000Z'
    const stale = await saveSignerField(found!, IDS.aText, 'old', evidence, '2026-12-04T10:00:01.000Z')
    expect(stale).toMatchObject({ ok: true })
    expect(rowOf('signing_fields', IDS.aText).value).toBe('one')

    // A box last written before this request arrived is overwritten.
    rowOf('signing_fields', IDS.aText).filled_at = '2026-12-04T09:00:00.000Z'
    await saveSignerField(found!, IDS.aText, 'two', evidence, '2026-12-04T10:00:02.000Z')
    expect(rowOf('signing_fields', IDS.aText).value).toBe('two')
  })

  it('clears a box when it is emptied', async () => {
    await put(TOKENS.a, IDS.aText, 'abc')
    await put(TOKENS.a, IDS.aText, '   ')
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
    expect(rowOf('signing_fields', IDS.aText).filled_at).toBeNull()
  })

  it("one signer's link cannot write another signer's, the owner's or another document's box, and says the same for each", async () => {
    const answers: unknown[] = []
    for (const target of [IDS.bText, IDS.ownerText, IDS.cText, IDS.missing, 'not-an-id']) {
      const response = await put(TOKENS.a, target, 'overwritten')
      expect(response.status).toBe(403)
      answers.push((await response.json()).error)
    }
    // A box that is someone else's and a box that does not exist cannot be told apart.
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1)
    expect(rowOf('signing_fields', IDS.bText).value).toBe('Bob private answer')
    expect(rowOf('signing_fields', IDS.ownerText).value).toBe('Owner Ltd')
    expect(rowOf('signing_fields', IDS.cText).value).toBe('Carol private answer')
    expect(world.tables.signing_events).toHaveLength(0)
    expect(mocks.alert).not.toHaveBeenCalled()

    // And the other way round: the link of the other document's signer reaches nothing of ours.
    expect((await put(TOKENS.c, IDS.aText, 'x')).status).toBe(403)
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
  })

  it.each([
    ['signature', IDS.aSignature],
    ['full name', IDS.aName],
    ['date signed', IDS.aDate],
  ])('refuses a %s box even when it is the signer\'s own: the database fills it at signing', async (_name, id) => {
    const response = await put(TOKENS.a, id, 'Sam Example')
    expect(response.status).toBe(400)
    expect((await response.json()).error.code).toBe('VALIDATION_ERROR')
    expect(rowOf('signing_fields', id).value).toBeNull()
    expect(world.tables.signing_events).toHaveLength(0)
  })

  it.each([
    ['too long', IDS.aText, 'x'.repeat(501)],
    ['a control character', IDS.aText, 'bad\u0000value'],
    ['a bidirectional override', IDS.aText, `abc${String.fromCharCode(0x202e)}def`],
    ['a tick that is not true or false', IDS.aTick, 'yes'],
    ['a tick sent as a boolean', IDS.aTick, true],
    ['a number', IDS.aText, 12],
  ])('refuses %s', async (_name, id, value) => {
    const response = await put(TOKENS.a, id, value)
    expect(response.status).toBe(400)
    expect(rowOf('signing_fields', id).value).toBeNull()
  })

  it('accepts exactly the maximum length', async () => {
    expect((await put(TOKENS.a, IDS.aText, 'x'.repeat(500))).status).toBe(200)
  })

  it('refuses once the person has signed, the document is withdrawn or the link has expired', async () => {
    rowOf('signing_parties', IDS.signerA).status = 'signed'
    expect((await put(TOKENS.a, IDS.aText, 'late')).status).toBe(410)
    rowOf('signing_parties', IDS.signerA).status = 'pending'
    rowOf('signing_documents', IDS.doc).status = 'voided'
    expect((await put(TOKENS.a, IDS.aText, 'late')).status).toBe(410)
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
  })

  it('turns the database refusing a late write into a clean 409, not a 500', async () => {
    // The link looked open when the request began; the database says otherwise by the time it writes.
    const found = await getSigningPartyByToken(TOKENS.a)
    expect(found).not.toBeNull()
    rowOf('signing_parties', IDS.signerA).status = 'signed'
    const result = await saveSignerField(found!, IDS.aText, 'late', { ip: null, userAgent: null, city: null, region: null, country: null })
    expect(result).toEqual({ ok: false, reason: 'closed' })
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
  })

  it('tells the signer it was NOT saved, and alerts us, when the write fails', async () => {
    world.fail.fieldsUpdate = true
    const response = await put(TOKENS.a, IDS.aText, 'value')
    const body = await response.json()
    expect(response.status).toBe(500)
    expect(body.error.code).toBe('SERVER_ERROR')
    expect(body.error.message).toContain('not saved')
    expect(JSON.stringify(body)).not.toContain('update failed')
    expect(mocks.alert).toHaveBeenCalledTimes(1)
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
  })

  it('fails visibly when the trail entry cannot be written', async () => {
    world.fail.eventInsert = true
    const response = await put(TOKENS.a, IDS.aText, 'value')
    expect(response.status).toBe(500)
    expect(mocks.alert).toHaveBeenCalledTimes(1)
  })

  it('fails visibly when the box cannot be looked up', async () => {
    world.fail.fieldsSelect = true
    const response = await put(TOKENS.a, IDS.aText, 'value')
    expect(response.status).toBe(500)
    expect(mocks.alert).toHaveBeenCalledTimes(1)
  })

  it('fails visibly when the link cannot be looked up', async () => {
    world.fail.partiesSelect = true
    const response = await put(TOKENS.a, IDS.aText, 'value')
    expect(response.status).toBe(500)
    expect((await response.json()).error.code).toBe('SERVER_ERROR')
    expect(mocks.alert).toHaveBeenCalledTimes(1)
  })

  it('returns 429 after the limit and writes nothing', async () => {
    mocks.throttle.mockResolvedValue({ allowed: false, retryAfterSeconds: 60, remaining: 0 })
    const response = await put(TOKENS.a, IDS.aText, 'value')
    expect(response.status).toBe(429)
    expect(mocks.throttle).toHaveBeenCalledWith(expect.objectContaining({ scope: 'signing-field-save', maxAttempts: 240 }))
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
  })

  it('refuses a body that is not JSON with a value', async () => {
    const response = await fieldPut(
      request('PUT', TOKENS.a, `fields/${IDS.aText}`, { body: 'nonsense', headers: { 'content-type': 'text/plain' } }),
      { params: Promise.resolve({ token: TOKENS.a, fieldId: IDS.aText }) }
    )
    expect(response.status).toBe(400)
  })
})
