/**
 * Builds the three PDFs of an uploaded document for a fixture and writes them to a folder, so a
 * person opens them and looks (a test of the code is not a look at the page). Writes nothing to
 * any database or storage. Usage: npx tsx scripts/testing/signing-uploads-render-check.ts <folder>
 *
 * Files: 1-original.pdf, 2-owner-signed.pdf, 3-finished.pdf. The fixture has a rotated page, a
 * landscape page and a crop box, an image signature, a typed signature, a name, a date, a tick,
 * a job title and a wrapped registered address.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib'
import sharp from 'sharp'
import { buildUploadedFinalPdf } from '../../src/lib/signing/uploads/final-build'
import { buildOwnerSignedPdf } from '../../src/lib/signing/uploads/owner-signed'
import { newDraftField } from '../../src/lib/signing/uploads/fields'
import { inspectPdf } from '../../src/lib/signing/uploads/pdf-inspect'
import { OWNER_RECIPIENT_KEY, type DraftField } from '../../src/lib/signing/uploads/types'
import type { SigningDocumentRow, SigningFieldRow, SigningPartyRow } from '../../src/lib/signing/types'

const folder = process.argv[2]
if (!folder) {
  console.error('Give the folder to write the PDFs to.')
  process.exit(2)
}
mkdirSync(folder, { recursive: true })

const DOC = '55555555-5555-4555-8555-555555555555'
const OWNER = '66666666-6666-4666-8666-666666666661'
const CLIENT = '66666666-6666-4666-8666-666666666662'
const SUPPLIER = '66666666-6666-4666-8666-666666666663'
const IMAGE_PATH = 'fixture/signature.png'

async function original(): Promise<Buffer> {
  const document = await PDFDocument.create()
  const font = await document.embedFont(StandardFonts.Helvetica)
  const specs: Array<{ size: [number, number]; rotate?: 90 | 270; crop?: [number, number, number, number] }> = [
    { size: [595.28, 841.89] },
    { size: [595.28, 841.89], rotate: 90 },
    { size: [841.89, 595.28] },
    { size: [700, 900], crop: [40, 60, 500, 700] },
  ]
  specs.forEach((spec, index) => {
    const page = document.addPage(spec.size)
    if (spec.crop) page.setCropBox(...spec.crop)
    if (spec.rotate) page.setRotation(degrees(spec.rotate))
    page.drawText(`Fixture page ${index + 1} (${spec.rotate ?? 0} degrees${spec.crop ? ', crop box' : ''})`, {
      x: (spec.crop?.[0] ?? 0) + 40, y: (spec.crop?.[1] ?? 0) + 60, size: 12, font,
    })
  })
  return Buffer.from(await document.save())
}

function row(partyId: string, field: DraftField, value: string | null): SigningFieldRow {
  return {
    id: field.id, document_id: DOC, party_id: partyId, type: field.type, label: field.label, required: false,
    page: field.page, x: field.x, y: field.y, width: field.width, height: field.height, value,
    filled_at: value ? new Date().toISOString() : null, created_at: new Date().toISOString(),
  }
}

async function main(): Promise<void> {
  const source = await original()
  writeFileSync(path.join(folder, '1-original.pdf'), source)
  const inspected = await inspectPdf(source)
  if (!inspected.ok) throw new Error(`fixture unreadable: ${inspected.code}`)

  const signatureImage = await sharp({ create: { width: 600, height: 150, channels: 4, background: { r: 10, g: 30, b: 130, alpha: 0.9 } } }).png().toBuffer()
  const place = (type: DraftField['type'], key: string, page: number, x: number, y: number, label?: string): DraftField =>
    newDraftField({ type, recipientKey: key, page, x, y, label })

  const ownerFields = [place('signature', OWNER_RECIPIENT_KEY, 1, 0.1, 0.1), place('full_name', OWNER_RECIPIENT_KEY, 1, 0.1, 0.2), place('date_signed', OWNER_RECIPIENT_KEY, 1, 0.5, 0.2)]
  const clientFields = [place('signature', 'c', 2, 0.1, 0.2), place('full_name', 'c', 2, 0.1, 0.3), place('date_signed', 'c', 2, 0.5, 0.3), place('text', 'c', 2, 0.1, 0.4, 'Registered address')]
  const supplierFields = [place('signature', 's', 3, 0.1, 0.2), place('checkbox', 's', 3, 0.1, 0.4), place('text', 's', 4, 0.1, 0.2, 'Job title'), place('signature', 's', 4, 0.1, 0.5)]

  const ownerSigned = await buildOwnerSignedPdf({
    original: source, pages: inspected.pages, fields: ownerFields, owner: { typedName: 'Peter Pitcher' },
    signedAt: new Date(), signatureImage,
  })
  writeFileSync(path.join(folder, '2-owner-signed.pdf'), ownerSigned)

  const rows: SigningFieldRow[] = [
    ...ownerFields.map((f) => row(OWNER, f, 'x')),
    row(CLIENT, clientFields[0], 'image'), row(CLIENT, clientFields[1], "Siobhán O'Brien"),
    row(CLIENT, clientFields[2], '04 Dec 2026'),
    row(CLIENT, clientFields[3], '12 High Street, Stanwell Moor, Staines-upon-Thames, Surrey, TW19 6AA, United Kingdom'),
    row(SUPPLIER, supplierFields[0], 'image'), row(SUPPLIER, supplierFields[1], 'true'),
    row(SUPPLIER, supplierFields[2], 'Managing Director'), row(SUPPLIER, supplierFields[3], 'typed'),
  ]
  const party = (id: string, role: string, name: string, extra: Partial<SigningPartyRow>): SigningPartyRow =>
    ({ id, document_id: DOC, role, name, email: null, status: 'signed', typed_name: name, ...extra }) as unknown as SigningPartyRow
  const parties = [
    party(OWNER, 'company', 'Peter Pitcher', {}),
    party(CLIENT, 'client', 'Siobhán O\'Brien', { signature_style: 'image', signature_image_path: IMAGE_PATH, signature_image_sha256: createHash('sha256').update(signatureImage).digest('hex') }),
    party(SUPPLIER, 'supplier', 'Tom Baker', { signature_style: 'image', signature_image_path: IMAGE_PATH, signature_image_sha256: createHash('sha256').update(signatureImage).digest('hex') }),
  ]
  // The second signer's signature field uses the typed style: give one of them a typed signature.
  parties[2] = { ...parties[2], signature_style: 'typed', signature_image_path: null, signature_image_sha256: null }
  rows[4] = { ...rows[4], value: 'typed' }
  rows[8] = { ...rows[8], value: 'typed' }

  // A stand-in for the database and storage, serving only this fixture.
  const admin = {
    from: () => ({ select: () => ({ eq: async () => ({ data: rows, error: null }) }) }),
    storage: { from: () => ({ download: async () => ({ data: new Blob([new Uint8Array(signatureImage)]), error: null }) }) },
  }
  const document = { id: DOC, title: 'Fixture agreement', kind: 'uploaded_document', brand: 'staff', version: 1 } as unknown as SigningDocumentRow

  try {
    const finished = await buildUploadedFinalPdf({ admin: admin as never, document, parties, source: ownerSigned })
    writeFileSync(path.join(folder, '3-finished.pdf'), finished)
    console.warn(`Wrote 3 PDFs to ${folder}`)
  } catch (error) {
    console.error('The finished copy could not be built (the record page needs stream F and a headless browser):', error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(2)
})
