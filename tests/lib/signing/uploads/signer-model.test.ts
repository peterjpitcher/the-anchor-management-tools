import { describe, expect, it } from 'vitest'
import type { SigningPartyContext } from '@/lib/signing/service'
import {
  UPLOADED_IDENTITY_UNAVAILABLE_MESSAGE,
  UPLOADED_PAGES_UNAVAILABLE_MESSAGE,
  buildUploadedSigningModel,
  uploadedSigningEndpoints,
} from '@/lib/signing/uploads/signer-model'
import type { PageGeometry } from '@/lib/signing/uploads/types'
import { uploadedSignerAgreementText } from '@/lib/signing/uploads/wording'

const PAGES: PageGeometry[] = [{ page: 1, cropBox: { x: 0, y: 0, width: 595, height: 842 }, rotation: 0, width: 595, height: 842 }]

function context(over: { brand?: 'staff' | 'guest'; party?: Record<string, unknown>; upload?: Record<string, unknown> | null } = {}): SigningPartyContext {
  const upload =
    over.upload === null
      ? {}
      : {
          upload: {
            draft_id: 'd1',
            message: 'Please sign by Friday.',
            sender_name: 'Peter at Orange Jelly',
            original_sha256: 'a',
            uploaded_sha256: 'b',
            page_count: 1,
            owner_party_id: 'o1',
            ...over.upload,
          },
        }
  return {
    document: {
      id: 'doc1',
      kind: 'uploaded_document',
      brand: over.brand ?? 'staff',
      title: 'Retainer agreement',
      context: upload,
      expires_at: '2027-01-11T12:00:00.000Z',
    },
    party: {
      id: 'p1',
      name: 'Sam Example',
      signing_for_company: false,
      company_name: null,
      job_title: null,
      token_expires_at: '2027-01-10T23:30:00.000Z',
      ...over.party,
    },
  } as unknown as SigningPartyContext
}

function build(over: Parameters<typeof context>[0] = {}, extra: Partial<Parameters<typeof buildUploadedSigningModel>[0]> = {}) {
  return buildUploadedSigningModel({ context: context(over), state: 'ready', blockedMessage: null, pages: PAGES, token: 'tok', ...extra })
}

describe('buildUploadedSigningModel', () => {
  it('opens the form for a ready link and carries the plain facts', () => {
    const model = build()
    expect(model.phase).toBe('form')
    expect(model.brand).toBe('staff')
    expect(model.title).toBe('Retainer agreement')
    expect(model.senderName).toBe('Peter at Orange Jelly')
    expect(model.message).toBe('Please sign by Friday.')
    expect(model.recipientName).toBe('Sam Example')
    expect(model.pages).toEqual(PAGES)
    expect(model.agreedText).toBe(uploadedSignerAgreementText('Retainer agreement'))
  })

  it('gives the expiry as a London date, the same in any zone', () => {
    // 23:30 UTC on 10 January is 23:30 in London in winter: still the 10th.
    expect(build().expiresOn).toBe('10 January 2027')
    // In summer 23:30 UTC is 00:30 the next day in London.
    expect(build({ party: { token_expires_at: '2027-06-10T23:30:00.000Z' } }).expiresOn).toBe('11 June 2027')
  })

  it('knows the endpoints as plain strings', () => {
    const { endpoints } = build()
    expect(endpoints).toEqual(uploadedSigningEndpoints('tok'))
    expect(endpoints.document).toBe('/api/sign/tok/document')
    expect(endpoints.fields).toBe('/api/sign/tok/fields')
    expect(endpoints.signatureImage).toBe('/api/sign/tok/signature-image')
    expect(endpoints.complete).toBe('/api/sign/tok/complete')
    expect(endpoints.decline).toBe('/api/sign/tok/decline')
    expect(JSON.parse(JSON.stringify(build()))).toEqual(build())
  })

  it('asks for company details only when the owner said the person signs for a company', () => {
    const individual = build({ party: { signing_for_company: false, company_name: 'Left over Ltd', job_title: 'Director' } })
    expect(individual.signingForCompany).toBe(false)
    expect(individual.companyName).toBeNull()
    expect(individual.jobTitle).toBeNull()

    const company = build({ party: { signing_for_company: true, company_name: ' Example Ltd ', job_title: 'Director' } })
    expect(company.signingForCompany).toBe(true)
    expect(company.companyName).toBe('Example Ltd')
    expect(company.jobTitle).toBe('Director')

    // Marked as a company but no name on record: nothing sensible to say "authorised to sign for".
    expect(build({ party: { signing_for_company: true, company_name: '  ' } }).signingForCompany).toBe(false)
  })

  it('falls back to the brand name when the document records no sender', () => {
    expect(build({ upload: { sender_name: null } }).senderName).toBe('Orange Jelly Limited')
    expect(build({ brand: 'guest', upload: { sender_name: null } }).senderName).toBe('The Anchor')
    expect(build({ upload: null }).message).toBeNull()
  })

  it('maps every state to a phase', () => {
    expect(build({}, { state: 'signed' }).phase).toBe('signed')
    expect(build({}, { state: 'declined' }).phase).toBe('declined')
    const expired = build({}, { state: 'expired', blockedMessage: 'This request has expired.' })
    expect(expired.phase).toBe('blocked')
    expect(expired.blockedMessage).toBe('This request has expired.')
    expect(expired.pages).toEqual([])
    expect(expired.message).toBeNull()
    expect(build({}, { state: 'needs_identity_check' }).blockedMessage).toBe(UPLOADED_IDENTITY_UNAVAILABLE_MESSAGE)
  })

  it('blocks, with a plain message, when the page sizes could not be read', () => {
    const model = build({}, { pages: [] })
    expect(model.phase).toBe('blocked')
    expect(model.blockedMessage).toBe(UPLOADED_PAGES_UNAVAILABLE_MESSAGE)
  })
})
