// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ throttle: vi.fn(), alert: vi.fn(), finalise: vi.fn(), signLegacy: vi.fn() }))

vi.mock('@/lib/guest/token-throttle', () => ({ checkGuestTokenThrottle: mocks.throttle }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/supabase/admin', async () => {
  const harness = await import('./uploaded-harness')
  return { createAdminClient: () => harness.makeAdmin() }
})
vi.mock('@/lib/signing/service', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/signing/service')>()
  return { ...original, finaliseSigningDocument: mocks.finalise, signSigningParty: mocks.signLegacy }
})

import { POST as completePost } from '@/app/api/sign/[token]/complete/route'
import { POST as legacySignPost } from '@/app/api/sign/[token]/sign/route'
import { getSigningPartyByToken } from '@/lib/signing/service'
import { sha256Hex } from '@/lib/signing/tokens'
import { completeUploadedSigning } from '@/lib/signing/uploads/sign'
import { saveSignerField } from '@/lib/signing/uploads/signer-fields'
import { uploadedSignerAgreementText } from '@/lib/signing/uploads/wording'
import { IDS, TOKENS, request, resetWorld, rowOf, throttleOk, world } from './uploaded-harness'

const AGREED = uploadedSignerAgreementText('Retainer agreement')
const imagePath = (partyId: string): string => `signing_upload/${IDS.series}/${IDS.doc}/signatures/${partyId}.png`
const recordedPath = (partyId: string, bytes: Buffer): string =>
  `signing_upload/${IDS.series}/${IDS.doc}/signatures/${partyId}-${sha256Hex(bytes)}.png`
const EVIDENCE = { ip: '203.0.113.9', userAgent: 'test-agent', city: null, region: null, country: null }

function body(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    typed_name: 'Alice Example',
    agreed: true,
    agreed_text: AGREED,
    signature: { style: 'typed' },
    values: { [IDS.aText]: '12345678', [IDS.aTick]: 'true' },
    ...extra,
  }
}
const complete = (token: string, json: unknown) =>
  completePost(request('POST', token, 'complete', { json }), { params: Promise.resolve({ token }) })

beforeEach(() => {
  vi.clearAllMocks()
  resetWorld()
  mocks.throttle.mockResolvedValue(throttleOk)
  mocks.alert.mockResolvedValue(undefined)
  mocks.finalise.mockResolvedValue({})
})

describe('POST /api/sign/[token]/complete', () => {
  it('writes the signer\'s own values, calls the signing function once for the link\'s own person and answers 201', async () => {
    const response = await complete(TOKENS.a, body())
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ success: true, signed: true, completed: false })

    expect(rowOf('signing_fields', IDS.aText).value).toBe('12345678')
    expect(rowOf('signing_fields', IDS.aTick).value).toBe('true')
    expect(world.rpcCalls).toHaveLength(1)
    expect(world.rpcCalls[0].name).toBe('signing_record_upload_signature')
    expect(world.rpcCalls[0].params).toMatchObject({
      p_party_id: IDS.signerA,
      p_typed_name: 'Alice Example',
      p_agreed_text: AGREED,
      p_method: 'link',
      p_signature_style: 'typed',
      p_signature_image_path: null,
      p_signature_image_sha256: null,
      p_signing_for_company: false,
      p_authority_confirmed: false,
      p_job_title: null,
      p_ip: '203.0.113.9',
    })
    expect(mocks.finalise).not.toHaveBeenCalled()
    expect(mocks.throttle).toHaveBeenCalledWith(expect.objectContaining({ scope: 'signing-complete', maxAttempts: 10 }))
  })

  it("refuses a value for another signer's, the owner's or another document's box, and writes nothing at all", async () => {
    for (const target of [IDS.bText, IDS.ownerText, IDS.cText, IDS.missing]) {
      const response = await complete(TOKENS.a, body({ values: { [IDS.aText]: 'honest answer', [target]: 'overwritten' } }))
      expect(response.status).toBe(403)
      expect((await response.json()).error.reason).toBe('field_not_found')
    }
    expect(rowOf('signing_fields', IDS.bText).value).toBe('Bob private answer')
    expect(rowOf('signing_fields', IDS.ownerText).value).toBe('Owner Ltd')
    expect(rowOf('signing_fields', IDS.cText).value).toBe('Carol private answer')
    // The honest answer in the same request was not half-written either.
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
    expect(world.rpcCalls).toHaveLength(0)
  })

  it.each([IDS.aSignature, IDS.aName, IDS.aDate])('refuses a value for a box the database fills (%s)', async (id) => {
    const response = await complete(TOKENS.a, body({ values: { [id]: 'forged' } }))
    expect(response.status).toBe(400)
    expect((await response.json()).error.reason).toBe('not_writable')
    expect(rowOf('signing_fields', id).value).toBeNull()
    expect(world.rpcCalls).toHaveLength(0)
  })

  it.each([
    ['an over-long value', { [IDS.aText]: 'x'.repeat(501) }, 'value_too_long'],
    ['a tick that is not true or false', { [IDS.aTick]: 'maybe' }, 'value_invalid'],
  ])('refuses %s', async (_name, values, reason) => {
    const response = await complete(TOKENS.a, body({ values }))
    expect(response.status).toBe(400)
    expect((await response.json()).error.reason).toBe(reason)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('refuses words that differ from the ones we would show, and a name that is not a name', async () => {
    const changed = await complete(TOKENS.a, body({ agreed_text: 'I agree to something else.' }))
    expect(changed.status).toBe(409)
    expect((await changed.json()).error.reason).toBe('agreement_text_changed')
    const name = await complete(TOKENS.a, body({ typed_name: '1' }))
    expect(name.status).toBe(400)
    expect((await name.json()).error.reason).toBe('name_not_acceptable')
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('refuses malformed bodies', async () => {
    expect((await complete(TOKENS.a, body({ agreed: false }))).status).toBe(400)
    expect((await complete(TOKENS.a, { typed_name: 'A B' })).status).toBe(400)
    expect((await complete(TOKENS.a, body({ signature: { style: 'crayon' } }))).status).toBe(400)
    expect((await complete(TOKENS.a, body({ values: { [IDS.aTick]: true } }))).status).toBe(400)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('refuses a document that was never served to this signer', async () => {
    rowOf('signing_parties', IDS.signerA).document_viewed_at = null
    const response = await complete(TOKENS.a, body())
    expect(response.status).toBe(409)
    expect((await response.json()).error.reason).toBe('document_not_viewed')
    expect(world.rpcCalls).toHaveLength(0)
  })

  it.each([
    ['an expired link', () => { rowOf('signing_parties', IDS.signerA).token_expires_at = '2020-01-01T00:00:00Z' }],
    ['a withdrawn document', () => { rowOf('signing_documents', IDS.doc).status = 'voided' }],
    ['an expired request', () => { rowOf('signing_documents', IDS.doc).expires_at = '2020-01-01T00:00:00Z' }],
    ['a declined document', () => { rowOf('signing_documents', IDS.doc).status = 'declined' }],
    ['a signer who has already signed', () => { rowOf('signing_parties', IDS.signerA).status = 'signed' }],
  ])('refuses %s with a plain message and writes nothing', async (_name, change) => {
    change()
    const response = await complete(TOKENS.a, body())
    expect(response.status).toBe(410)
    expect((await response.json()).error.code).toBe('NOT_AVAILABLE')
    expect(world.rpcCalls).toHaveLength(0)
    expect(rowOf('signing_fields', IDS.aText).value).toBeNull()
  })

  it('refuses a link that belongs to a different kind of document', async () => {
    rowOf('signing_documents', IDS.doc).kind = 'contract_booking'
    expect((await complete(TOKENS.a, body())).status).toBe(404)
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('refuses a link that a newer one has replaced while the page was open', async () => {
    const context = await getSigningPartyByToken(TOKENS.a)
    rowOf('signing_parties', IDS.signerA).hashed_token = 'f'.repeat(64)
    const result = await completeUploadedSigning({
      context: context!,
      evidence: EVIDENCE,
      body: { typedName: 'Alice Example', agreedText: AGREED, signature: { style: 'typed' }, values: {}, jobTitle: null, companyName: null, authorityConfirmed: false },
    })
    expect(result).toEqual({ ok: false, reason: 'link_replaced' })
    expect(world.rpcCalls).toHaveLength(0)
  })

  it('refuses a second POST after signing with the existing answer, and signs once only', async () => {
    expect((await complete(TOKENS.a, body())).status).toBe(201)
    const again = await complete(TOKENS.a, body())
    expect(again.status).toBe(410)
    expect((await again.json()).error.message).toContain('already signed')
    expect(world.rpcCalls).toHaveLength(1)
  })

  describe('what the database says no to', () => {
    it.each([
      ['signature_style_missing', 422, 'Please add your signature.'],
      ['signature_style_invalid', 422, 'Please choose how to add your signature.'],
      ['signature_image_missing', 422, 'Your signature image was not received. Please add it again.'],
      ['authority_not_confirmed', 422, 'Please confirm you are allowed to sign for the company.'],
      ['job_title_missing', 422, 'Please enter your job title.'],
      ['document_not_viewed', 409, 'Please open the document before you sign it.'],
      ['identity_not_checked', 403, 'Please confirm your date of birth first.'],
      ['already_signed', 409, 'You have already signed this document.'],
      ['already_declined', 409, 'You have already declined this document.'],
      ['link_expired', 410, 'This link has expired. Please ask us to send a new one.'],
      ['document_expired', 410, 'This request has expired. Please ask us to send the document again.'],
      ['document_voided', 410, 'This document has been withdrawn. There is nothing for you to sign.'],
      ['document_declined', 410, 'This document was declined by another signer and is no longer open.'],
      ['document_superseded', 410, 'This document has been replaced by a newer version.'],
      ['wrong_kind', 404, 'This link is not valid. Please use the link in your most recent email.'],
      ['not_found', 404, 'This link is not valid. Please use the link in your most recent email.'],
    ])('%s gives status %i and a plain message', async (reason, status, message) => {
      world.rpcOverride = () => ({ ok: false, reason })
      const response = await complete(TOKENS.a, body())
      const answer = await response.json()
      expect(response.status).toBe(status)
      expect(answer.success).toBe(false)
      expect(answer.error.message).toBe(message)
      expect(answer.error.reason).toBe(reason)
      expect(mocks.finalise).not.toHaveBeenCalled()
    })

    it('passes the empty required boxes back so the page can point at them', async () => {
      world.rpcOverride = () => ({ ok: false, reason: 'required_fields_missing', field_ids: [IDS.aText] })
      const response = await complete(TOKENS.a, body({ values: {} }))
      const answer = await response.json()
      expect(response.status).toBe(422)
      expect(answer.error.reason).toBe('required_fields_missing')
      expect(answer.error.field_ids).toEqual([IDS.aText])
      expect(answer.error.message).toContain('required')
    })

    it('says something plain for a reason it has never heard of, rather than success', async () => {
      world.rpcOverride = () => ({ ok: false, reason: 'something_new' })
      const response = await complete(TOKENS.a, body())
      expect(response.status).toBe(409)
      expect((await response.json()).error.message).toContain('could not be signed')
    })
  })

  describe('an older autosave landing while the person signs', () => {
    it('is put right before the signing function runs, so the signature carries the final value', async () => {
      let landed = false
      world.afterFieldUpdate = (fieldId) => {
        // The older save (value A) lands just after completion wrote value B.
        if (fieldId === IDS.aText && !landed) {
          landed = true
          rowOf('signing_fields', IDS.aText).value = 'older answer'
        }
      }
      let storedAtSigning: unknown = null
      world.rpcOverride = () => {
        storedAtSigning = rowOf('signing_fields', IDS.aText).value
        return undefined
      }
      const response = await complete(TOKENS.a, body())
      expect(response.status).toBe(201)
      expect(landed).toBe(true)
      expect(storedAtSigning).toBe('12345678')
      expect(mocks.alert).not.toHaveBeenCalled()
    })

    it('raises an alert naming the box when it lands after the check, because it can no longer be corrected', async () => {
      world.rpcOverride = () => {
        rowOf('signing_fields', IDS.aText).value = 'older answer'
        return undefined
      }
      const response = await complete(TOKENS.a, body())
      expect(response.status).toBe(201)
      expect(mocks.alert).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(mocks.alert.mock.calls[0])).toContain(IDS.aText)
    })

    it('is refused by the save itself when it started before the box was last written', async () => {
      const started = new Date(Date.now() - 1000).toISOString()
      rowOf('signing_fields', IDS.aText).value = '12345678'
      rowOf('signing_fields', IDS.aText).filled_at = new Date().toISOString()
      const found = await getSigningPartyByToken(TOKENS.a)
      const result = await saveSignerField(found!, IDS.aText, 'older answer', EVIDENCE, started)
      expect(result.ok).toBe(true)
      expect(rowOf('signing_fields', IDS.aText).value).toBe('12345678')
      // A save that started after the last write does go through.
      const later = await saveSignerField(found!, IDS.aText, 'newer answer', EVIDENCE, new Date(Date.now() + 1000).toISOString())
      expect(later.ok).toBe(true)
      expect(rowOf('signing_fields', IDS.aText).value).toBe('newer answer')
    })
  })

  describe('signature images', () => {
    const stored = Buffer.from('already re-encoded png bytes')

    it('reads the staged image, fingerprints it itself and passes its path and hash', async () => {
      world.storage.set(imagePath(IDS.signerA), stored)
      const response = await complete(TOKENS.a, body({ signature: { style: 'drawn' } }))
      expect(response.status).toBe(201)
      expect(world.rpcCalls[0].params).toMatchObject({
        p_signature_style: 'drawn',
        p_signature_image_path: recordedPath(IDS.signerA, stored),
        p_signature_image_sha256: sha256Hex(stored),
      })
    })

    it('records an immutable copy: a later upload to the staging path cannot change what was signed', async () => {
      world.storage.set(imagePath(IDS.signerA), stored)
      expect((await complete(TOKENS.a, body({ signature: { style: 'drawn' } }))).status).toBe(201)
      const recorded = String(world.rpcCalls[0].params.p_signature_image_path)
      expect(recorded).not.toBe(imagePath(IDS.signerA))
      // A second tab overwrites the staging path afterwards.
      world.storage.set(imagePath(IDS.signerA), Buffer.from('a different picture'))
      const kept = world.storage.get(recorded)
      expect(kept).toEqual(stored)
      expect(sha256Hex(kept as Buffer)).toBe(world.rpcCalls[0].params.p_signature_image_sha256)
    })

    it('treats the recorded copy already being there (a second attempt) as success, without rewriting it', async () => {
      world.storage.set(imagePath(IDS.signerA), stored)
      world.storage.set(recordedPath(IDS.signerA, stored), stored)
      const response = await complete(TOKENS.a, body({ signature: { style: 'image' } }))
      expect(response.status).toBe(201)
      expect(world.rpcCalls[0].params.p_signature_image_path).toBe(recordedPath(IDS.signerA, stored))
    })

    it('signs nothing, and says so, when the recorded copy cannot be written', async () => {
      world.storage.set(imagePath(IDS.signerA), stored)
      world.fail.upload = true
      const response = await complete(TOKENS.a, body({ signature: { style: 'image' } }))
      expect(response.status).toBe(500)
      expect(world.rpcCalls).toHaveLength(0)
    })

    it("never uses another signer's staged image", async () => {
      world.storage.set(imagePath(IDS.signerB), stored)
      const response = await complete(TOKENS.a, body({ signature: { style: 'image' } }))
      expect(response.status).toBe(422)
      expect((await response.json()).error.reason).toBe('signature_image_missing')
      expect(world.rpcCalls).toHaveLength(0)
    })

    it('ignores a path or fingerprint sent in the request', async () => {
      world.storage.set(imagePath(IDS.signerA), stored)
      await complete(TOKENS.a, body({ signature: { style: 'image', path: 'signing_upload/other', sha256: 'a'.repeat(64) } }))
      expect(world.rpcCalls[0].params.p_signature_image_path).toBe(recordedPath(IDS.signerA, stored))
      expect(world.rpcCalls[0].params.p_signature_image_sha256).toBe(sha256Hex(stored))
    })

    it('fails visibly, and signs nothing, when the staged image cannot be read', async () => {
      world.storage.set(imagePath(IDS.signerA), stored)
      world.fail.download = true
      const response = await complete(TOKENS.a, body({ signature: { style: 'image' } }))
      expect(response.status).toBe(500)
      expect((await response.json()).error.message).toContain('not saved')
      expect(mocks.alert).toHaveBeenCalledTimes(1)
      expect(world.rpcCalls).toHaveLength(0)
    })
  })

  describe('signing for a company', () => {
    it('sends the job title, company and authority only for a person the owner marked as signing for one', async () => {
      rowOf('signing_parties', IDS.signerA).signing_for_company = true
      const response = await complete(TOKENS.a, body({ job_title: ' Director ', company_name: 'Acme Ltd', authority_confirmed: true }))
      expect(response.status).toBe(201)
      expect(world.rpcCalls[0].params).toMatchObject({
        p_signing_for_company: true,
        p_authority_confirmed: true,
        p_job_title: 'Director',
        p_company_name: 'Acme Ltd',
      })
    })

    it('cannot be switched on by the request: a private individual\'s extras are dropped', async () => {
      const response = await complete(TOKENS.a, body({ job_title: 'Director', company_name: 'Acme Ltd', authority_confirmed: true, signing_for_company: true }))
      expect(response.status).toBe(201)
      expect(world.rpcCalls[0].params).toMatchObject({
        p_signing_for_company: false,
        p_authority_confirmed: false,
        p_job_title: null,
        p_company_name: null,
      })
    })

    it('does not count authority as confirmed unless it is exactly true', async () => {
      rowOf('signing_parties', IDS.signerA).signing_for_company = true
      expect((await complete(TOKENS.a, body({ authority_confirmed: 'true' }))).status).toBe(400)
      expect(world.rpcCalls).toHaveLength(0)
    })
  })

  describe('two outside signers', () => {
    it('is part signed after the first and completed after the second, finishing once', async () => {
      const first = await complete(TOKENS.a, body())
      expect(await first.json()).toMatchObject({ signed: true, completed: false })
      expect(rowOf('signing_documents', IDS.doc).status).toBe('part_signed')
      expect(mocks.finalise).not.toHaveBeenCalled()

      const second = await complete(TOKENS.b, {
        typed_name: 'Bob Example',
        agreed: true,
        agreed_text: AGREED,
        signature: { style: 'typed' },
        values: { [IDS.bText]: 'Bob answer' },
      })
      expect(await second.json()).toMatchObject({ signed: true, completed: true })
      expect(rowOf('signing_documents', IDS.doc).status).toBe('completed')
      expect(mocks.finalise).toHaveBeenCalledTimes(1)
      expect(mocks.finalise).toHaveBeenCalledWith(IDS.doc)
      expect(world.rpcCalls.map((call) => call.params.p_party_id)).toEqual([IDS.signerA, IDS.signerB])
    })

    it('still reports the signature when finishing off fails, and alerts us', async () => {
      await complete(TOKENS.a, body())
      mocks.finalise.mockRejectedValue(new Error('browser would not start'))
      const second = await complete(TOKENS.b, {
        typed_name: 'Bob Example', agreed: true, agreed_text: AGREED, signature: { style: 'typed' }, values: {},
      })
      expect(second.status).toBe(201)
      expect(mocks.alert).toHaveBeenCalledTimes(1)
      expect(mocks.alert).toHaveBeenCalledWith(expect.stringContaining('not finalised'), expect.any(Error), expect.anything())
    })
  })

  describe('our own faults are never the signer\'s mistake', () => {
    it.each([
      ['the signing function errors', () => { world.fail.rpc = true }],
      ['the signing function gives no answer', () => { world.rpcOverride = () => null }],
      ['the signing function gives rubbish', () => { world.rpcOverride = () => 'ok' }],
      ['the boxes cannot be read', () => { world.fail.fieldsSelect = true }],
      ['a value cannot be written', () => { world.fail.fieldsUpdate = true }],
      ['the signer cannot be read', () => { world.fail.partiesSelect = true }],
    ])('says it was not saved, alerts us and records nothing when %s', async (_name, break_) => {
      break_()
      const response = await complete(TOKENS.a, body())
      const answer = await response.json()
      expect(response.status).toBe(500)
      expect(answer.success).toBe(false)
      expect(answer.error.code).toBe('SERVER_ERROR')
      expect(answer.error.message).toContain('not saved')
      expect(answer.signed).toBeUndefined()
      expect(mocks.alert).toHaveBeenCalledTimes(1)
      expect(rowOf('signing_parties', IDS.signerA).status).toBe('pending')
      expect(mocks.finalise).not.toHaveBeenCalled()
    })
  })

  it('returns 429 after the limit and does nothing', async () => {
    mocks.throttle.mockResolvedValue({ allowed: false, retryAfterSeconds: 90, remaining: 0 })
    const response = await complete(TOKENS.a, body())
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('90')
    expect(world.rpcCalls).toHaveLength(0)
  })
})

describe('POST /api/sign/[token]/sign for an uploaded document', () => {
  it('refuses, because that document is signed on its own page, and never reaches the old signing path', async () => {
    const response = await legacySignPost(
      request('POST', TOKENS.a, 'sign', { json: { typed_name: 'Alice Example', agreed: true, agreed_text: AGREED } }),
      { params: Promise.resolve({ token: TOKENS.a }) }
    )
    expect(response.status).toBe(409)
    const answer = await response.json()
    expect(answer.error.code).toBe('REFUSED')
    expect(answer.error.message).toBe('This document is signed on its own page')
    expect(mocks.signLegacy).not.toHaveBeenCalled()
    expect(world.rpcCalls).toHaveLength(0)
  })
})
