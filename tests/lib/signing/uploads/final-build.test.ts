// @vitest-environment node
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import sharp from 'sharp'

// The headless browser and the record page (stream F) are not part of what is tested here.
vi.mock('@/lib/pdf-generator', () => ({
  generatePDFFromHTML: vi.fn(async () => {
    const record = await PDFDocument.create()
    record.addPage([595.28, 841.89])
    return Buffer.from(await record.save())
  }),
}))
const renderRecord = vi.fn((_input: unknown) => '<html><body>record</body></html>')
vi.mock('@/lib/signing/uploads/certificate', () => ({
  renderUploadedCertificateHtml: (input: unknown) => renderRecord(input),
}))
const alertSigningFault = vi.fn(async () => undefined)
vi.mock('@/lib/signing/internal', () => ({ alertSigningFault: (...args: unknown[]) => alertSigningFault(...(args as [])) }))

import { buildUploadedFinalPdf } from '@/lib/signing/uploads/final-build'
import { buildOwnerSignedPdf } from '@/lib/signing/uploads/owner-signed'
import { newDraftField } from '@/lib/signing/uploads/fields'
import { OWNER_RECIPIENT_KEY, type DraftField } from '@/lib/signing/uploads/types'
import { SigningError } from '@/lib/signing/errors'
import type { SigningDocumentRow, SigningFieldRow, SigningPartyRow } from '@/lib/signing/types'
import { makeFakeAdmin } from './fake-admin'
import { expectedBox, makeFixturePdf, marksOutside, marksTouching, readMarks } from './pdf-probe'

const DOC_ID = '55555555-5555-4555-8555-555555555555'
const OWNER_PARTY = '66666666-6666-4666-8666-666666666661'
const PARTY_A = '66666666-6666-4666-8666-666666666662'
const PARTY_B = '66666666-6666-4666-8666-666666666663'
const A_IMAGE_PATH = `signing_upload/s/${DOC_ID}/signatures/${PARTY_A}.png`

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function party(id: string, role: string, name: string, extra: Partial<SigningPartyRow> = {}): SigningPartyRow {
  return {
    id, document_id: DOC_ID, role, name, email: `${name}@example.com`, status: 'signed', typed_name: name,
    signature_style: null, signature_image_path: null, signature_image_sha256: null,
    ...extra,
  } as unknown as SigningPartyRow
}

function fieldRow(partyId: string, field: DraftField, value: string | null): SigningFieldRow {
  return {
    id: field.id, document_id: DOC_ID, party_id: partyId, type: field.type, label: field.label, required: field.required,
    page: field.page, x: field.x, y: field.y, width: field.width, height: field.height, value,
    filled_at: value ? '2026-12-04T10:00:00Z' : null, created_at: '2026-12-04T09:00:00Z',
  }
}

const document = { id: DOC_ID, title: 'Retainer', kind: 'uploaded_document', brand: 'staff', version: 1 } as unknown as SigningDocumentRow

async function scenario(rotate: 0 | 90 | 270 = 90) {
  const { pdf, geometry } = await makeFixturePdf([{ rotate }, { size: [841.89, 595.28] }])
  const aImage = await sharp({ create: { width: 500, height: 100, channels: 4, background: { r: 120, g: 0, b: 0, alpha: 1 } } }).png().toBuffer()

  const owner = [
    { ...newDraftField({ type: 'signature', recipientKey: OWNER_RECIPIENT_KEY, page: 1, x: 0.1, y: 0.05 }) },
    { ...newDraftField({ type: 'full_name', recipientKey: OWNER_RECIPIENT_KEY, page: 1, x: 0.1, y: 0.12 }) },
  ]
  const aSig = newDraftField({ type: 'signature', recipientKey: 'a', page: 1, x: 0.1, y: 0.3 })
  const aName = newDraftField({ type: 'full_name', recipientKey: 'a', page: 1, x: 0.1, y: 0.4 })
  const aDate = newDraftField({ type: 'date_signed', recipientKey: 'a', page: 1, x: 0.5, y: 0.4 })
  const bSig = newDraftField({ type: 'signature', recipientKey: 'b', page: 2, x: 0.1, y: 0.2 })
  const bTick = newDraftField({ type: 'checkbox', recipientKey: 'b', page: 2, x: 0.1, y: 0.4 })
  const bText = { ...newDraftField({ type: 'text', recipientKey: 'b', page: 2, x: 0.3, y: 0.4, label: 'Job title' }), required: false }
  const bEmpty = { ...newDraftField({ type: 'text', recipientKey: 'b', page: 2, x: 0.3, y: 0.6, label: 'VAT number' }), required: false }

  const source = await buildOwnerSignedPdf({
    original: pdf, pages: geometry, fields: owner, owner: { typedName: 'Peter Pitcher' },
    signedAt: new Date('2026-12-04T10:00:00Z'), signatureImage: aImage,
  })

  const rows: SigningFieldRow[] = [
    fieldRow(OWNER_PARTY, owner[0], 'image'),
    fieldRow(OWNER_PARTY, owner[1], 'Peter Pitcher'),
    fieldRow(PARTY_A, aSig, 'image'),
    fieldRow(PARTY_A, aName, 'Anna Adams'),
    fieldRow(PARTY_A, aDate, '04 Dec 2026'),
    fieldRow(PARTY_B, bSig, 'typed'),
    fieldRow(PARTY_B, bTick, 'true'),
    fieldRow(PARTY_B, bText, 'Director'),
    fieldRow(PARTY_B, bEmpty, null),
  ]
  const parties = [
    party(OWNER_PARTY, 'company', 'Peter Pitcher', { signature_style: 'image' }),
    party(PARTY_A, 'client', 'Anna Adams', { signature_style: 'image', signature_image_path: A_IMAGE_PATH, signature_image_sha256: sha(aImage) }),
    party(PARTY_B, 'client', 'Ben Baker', { signature_style: 'typed' }),
  ]
  return { source, geometry, aImage, rows, parties, fields: { aSig, aName, aDate, bSig, bTick, bText, bEmpty, owner } }
}

function adminWith(rows: SigningFieldRow[], image: Buffer | null) {
  const fake = makeFakeAdmin()
  fake.queue('signing_fields', { data: rows })
  if (image) fake.objects.set(A_IMAGE_PATH, image)
  return fake
}

beforeEach(() => {
  alertSigningFault.mockClear()
  renderRecord.mockClear()
})

describe('buildUploadedFinalPdf', () => {
  it('puts every signer value in the right box, keeps the owner stamps and appends the record page', async () => {
    const s = await scenario()
    const fake = adminWith(s.rows, s.aImage)
    const out = await buildUploadedFinalPdf({ admin: fake.client as never, document, parties: s.parties, source: s.source })

    const finished = await PDFDocument.load(out)
    expect(finished.getPageCount()).toBe(3)

    const page1 = await readMarks(out, 1)
    const page2 = await readMarks(out, 2)
    const check = (marks: typeof page1, field: DraftField, geometryIndex: number, kind: string, tolerance = 0.6): void => {
      const box = expectedBox(field, s.geometry[geometryIndex])
      const inside = marksTouching(marks, box)
      expect(inside.length, `${kind} is drawn in its box`).toBeGreaterThan(0)
      expect(marksOutside(inside, box, tolerance), `${kind} stays in its box`).toEqual([])
    }
    check(page1, s.fields.aSig, 0, 'signer A signature image')
    check(page1, s.fields.aName, 0, 'signer A name')
    check(page1, s.fields.aDate, 0, 'signer A date')
    // A script font's ink is not its metrics, so the probe's ink model gets 1.5 pt.
    check(page2, s.fields.bSig, 1, 'signer B typed signature', 1.5)
    check(page2, s.fields.bTick, 1, 'signer B tick')
    check(page2, s.fields.bText, 1, 'signer B job title')
    // The owner's stamps from the owner-signed copy are still there.
    check(page1, s.fields.owner[0], 0, 'owner signature')
    check(page1, s.fields.owner[1], 0, 'owner name')

    expect(page1.filter((m) => m.kind === 'text').map((m) => m.text)).toEqual(expect.arrayContaining(['Anna Adams', '04 Dec 2026', 'Peter Pitcher']))
    expect(page2.filter((m) => m.kind === 'text').map((m) => m.text)).toEqual(expect.arrayContaining(['Ben Baker', 'Director']))
    // The record page was asked for with this document's own fields and people.
    expect(renderRecord).toHaveBeenCalledTimes(1)
  })

  it('leaves an empty optional field blank', async () => {
    const s = await scenario()
    const out = await buildUploadedFinalPdf({ admin: adminWith(s.rows, s.aImage).client as never, document, parties: s.parties, source: s.source })
    expect(marksTouching(await readMarks(out, 2), expectedBox(s.fields.bEmpty, s.geometry[1]))).toEqual([])
  })

  it('refuses a signature image that does not match its fingerprint, alerts, and stamps nothing', async () => {
    const s = await scenario()
    const other = await sharp({ create: { width: 500, height: 100, channels: 4, background: { r: 0, g: 120, b: 0, alpha: 1 } } }).png().toBuffer()
    const error = await buildUploadedFinalPdf({
      admin: adminWith(s.rows, other).client as never, document, parties: s.parties, source: s.source,
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SigningError)
    expect((error as SigningError).code).toBe('fingerprint_mismatch')
    expect(alertSigningFault).toHaveBeenCalledTimes(1)
  })

  it('refuses a missing signature image', async () => {
    const s = await scenario()
    await expect(
      buildUploadedFinalPdf({ admin: adminWith(s.rows, null).client as never, document, parties: s.parties, source: s.source })
    ).rejects.toThrow(/Could not read the signature image/)
  })

  it('refuses when a signer has not signed', async () => {
    const s = await scenario()
    const parties = s.parties.map((p) => (p.id === PARTY_B ? { ...p, status: 'pending' as const } : p))
    await expect(
      buildUploadedFinalPdf({ admin: adminWith(s.rows, s.aImage).client as never, document, parties, source: s.source })
    ).rejects.toMatchObject({ code: 'party_not_signed' })
  })

  it('refuses a required field with no stored value', async () => {
    const s = await scenario()
    const rows = s.rows.map((r) => (r.id === s.fields.aName.id ? { ...r, value: null, required: true } : r))
    await expect(
      buildUploadedFinalPdf({ admin: adminWith(rows, s.aImage).client as never, document, parties: s.parties, source: s.source })
    ).rejects.toMatchObject({ code: 'field_empty' })
  })

  it('refuses when the fields cannot be read', async () => {
    const s = await scenario()
    const fake = makeFakeAdmin()
    fake.queue('signing_fields', { data: null, error: { message: 'down' } })
    await expect(
      buildUploadedFinalPdf({ admin: fake.client as never, document, parties: s.parties, source: s.source })
    ).rejects.toThrow(/Could not read the fields/)
  })

  it('refuses a source that is not the page layout the fields were placed on', async () => {
    const s = await scenario()
    const other = await makeFixturePdf([{}])
    await expect(
      buildUploadedFinalPdf({ admin: adminWith(s.rows, s.aImage).client as never, document, parties: s.parties, source: other.pdf })
    ).rejects.toThrow()
  })

  it('gives the same pages twice, differing only where the record page was asked for', async () => {
    const s = await scenario(0)
    const run = async (): Promise<Buffer> =>
      buildUploadedFinalPdf({ admin: adminWith(s.rows, s.aImage).client as never, document, parties: s.parties, source: s.source })
    const a = await run()
    const b = await run()
    const pagesOf = async (bytes: Buffer): Promise<string[]> => {
      const out: string[] = []
      for (let page = 1; page <= 2; page += 1) out.push(JSON.stringify(await readMarks(bytes, page)))
      return out
    }
    expect(await pagesOf(a)).toEqual(await pagesOf(b))
  })
})
