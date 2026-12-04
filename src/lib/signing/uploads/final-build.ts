import { createHash } from 'node:crypto'
import { generatePDFFromHTML } from '@/lib/pdf-generator'
import { SIGNED_DOCUMENTS_BUCKET } from '@/lib/signing/types'
import type { SigningDocumentRow, SigningFieldRow, SigningPartyRow } from '../types'
import { appendCertificate, type CertificateParty } from '../certificate'
import { SigningError } from '../errors'
import { alertSigningFault, type AdminClient } from '../internal'
import { renderUploadedCertificateHtml } from './certificate'
import { inspectPdf } from './pdf-inspect'
import { stampFields, type Stamp } from './pdf-stamp'

/**
 * The finished PDF of an uploaded document. Must not import `../service` (service.ts imports
 * this file).
 *
 * It starts from `source`, the owner-signed copy (already checked against its fingerprint by
 * `readSourcePdf`), never from the original upload: the owner's stamps are already on it. Each
 * outside signer's stored values are stamped on, then the record page is appended.
 *
 * Fail closed: a signed person whose value is missing, a signature image that cannot be read or
 * does not match the fingerprint the database recorded, or a page that does not match its
 * geometry stops the build. A finished copy is never produced with a box left empty.
 */

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** A signer's stored signature image, checked against the fingerprint the database recorded. */
async function readSignatureImage(admin: AdminClient, document: SigningDocumentRow, party: SigningPartyRow): Promise<Buffer> {
  const path = party.signature_image_path
  const expected = party.signature_image_sha256
  if (!path || !expected) {
    throw new SigningError('signature_image_missing', `${party.name} signed with an image but no image is recorded.`)
  }
  const { data, error } = await admin.storage.from(SIGNED_DOCUMENTS_BUCKET).download(path)
  if (error || !data) {
    throw new Error(`Could not read the signature image of ${party.name}: ${error?.message ?? 'no data'}`)
  }
  const bytes = Buffer.from(await data.arrayBuffer())
  if (sha256Hex(bytes) !== expected) {
    const mismatch = new SigningError('fingerprint_mismatch', 'A stored signature image does not match its fingerprint.')
    await alertSigningFault('a signature image does not match its fingerprint', mismatch, {
      documentId: document.id,
      partyId: party.id,
    })
    throw mismatch
  }
  return bytes
}

function blank(value: string | null): boolean {
  return value === null || value.trim().length === 0
}

function incomplete(party: SigningPartyRow, field: SigningFieldRow): SigningError {
  return new SigningError('field_empty', `A required ${field.type.replace('_', ' ')} field of ${party.name} has no value.`)
}

export async function buildUploadedFinalPdf(input: {
  admin: AdminClient
  document: SigningDocumentRow
  parties: SigningPartyRow[]
  source: Buffer
}): Promise<Buffer> {
  const { admin, document, parties, source } = input

  const { data: fieldRows, error: fieldsError } = await admin
    .from('signing_fields')
    .select('*')
    .eq('document_id', document.id)
  if (fieldsError || !fieldRows) {
    throw new Error(`Could not read the fields of the document: ${fieldsError?.message ?? 'no data'}`)
  }
  const fields = (fieldRows as SigningFieldRow[])
    .slice()
    .sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))

  const inspected = await inspectPdf(source)
  if (!inspected.ok) {
    throw new SigningError('source_unreadable', `The owner-signed copy could not be read (${inspected.code}).`)
  }

  const partyById = new Map(parties.map((party) => [party.id, party]))
  const images = new Map<string, Buffer>()
  const stamps: Stamp[] = []

  for (const field of fields) {
    const party = partyById.get(field.party_id)
    if (!party) throw new SigningError('field_party_missing', 'A field belongs to a person who is not on the document.')
    // The owner's fields are already on the owner-signed copy.
    if (party.role === 'company') continue
    if (party.status !== 'signed') {
      throw new SigningError('party_not_signed', `${party.name} has not signed, so the finished copy cannot be built.`)
    }
    const placed = { page: field.page, x: field.x, y: field.y, width: field.width, height: field.height, label: field.label }

    switch (field.type) {
      case 'signature': {
        if (party.signature_style === 'typed') {
          if (blank(party.typed_name)) throw incomplete(party, field)
          stamps.push({ field: placed, value: { kind: 'typed_signature', name: party.typed_name as string } })
        } else if (party.signature_style === 'image' || party.signature_style === 'drawn') {
          let png = images.get(party.id)
          if (!png) {
            png = await readSignatureImage(admin, document, party)
            images.set(party.id, png)
          }
          stamps.push({ field: placed, value: { kind: 'image', png } })
        } else {
          throw new SigningError('signature_style_missing', `${party.name} signed but no signature style is recorded.`)
        }
        break
      }
      case 'full_name':
      case 'date_signed':
      case 'text': {
        if (blank(field.value)) {
          if (field.required) throw incomplete(party, field)
          break
        }
        stamps.push({ field: placed, value: { kind: 'text', text: (field.value as string).trim() } })
        break
      }
      case 'checkbox': {
        const ticked = field.value === 'true'
        if (!ticked && field.required) throw incomplete(party, field)
        stamps.push({ field: placed, value: { kind: 'tick', ticked } })
        break
      }
    }
  }

  const stamped = await stampFields({ pdf: source, pages: inspected.pages, stamps })

  const certificateParties: CertificateParty[] = parties.map((party) => ({ ...party, witnessName: null }))
  const certificatePdf = await generatePDFFromHTML(
    renderUploadedCertificateHtml({ document, parties: certificateParties, fields })
  )
  return Buffer.from(await appendCertificate(stamped, certificatePdf))
}
