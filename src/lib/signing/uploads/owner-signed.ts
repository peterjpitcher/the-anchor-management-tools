import { formatUploadSignedDate } from './dates'
import { stampFields, type PlacedField, type Stamp } from './pdf-stamp'
import { OWNER_RECIPIENT_KEY, type DraftField, type PageGeometry } from './types'

/**
 * The owner-signed copy (plan D.1): the processed original with the owner's own fields filled in.
 * It is built at Send, stored once as `document.pdf`, shown to every signer, and its SHA-256 is
 * the document's source fingerprint. Server only (pdf-lib).
 *
 * The owner's `Date signed` is formatted here with the fixed month table so it matches what the
 * database writes when his signature is recorded; Send checks the two agree.
 */

export interface OwnerSignedInput {
  /** The processed original (never the raw upload). */
  original: Buffer
  pages: PageGeometry[]
  /** Every field of the draft, the owner's and the signers'. Only the owner's are stamped. */
  fields: DraftField[]
  owner: { typedName: string }
  /** The instant his signature is recorded; the London date of it is stamped. */
  signedAt: Date
  /** His saved signature as a PNG (already re-encoded), required when he has a signature field. */
  signatureImage: Buffer | null
}

function place(field: DraftField): PlacedField {
  return { page: field.page, x: field.x, y: field.y, width: field.width, height: field.height, label: field.label }
}

/** A stable order, so the same input always draws in the same order. */
function inReadingOrder(fields: DraftField[]): DraftField[] {
  return [...fields].sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))
}

function ownerStamps(input: OwnerSignedInput): Stamp[] {
  const stamps: Stamp[] = []
  const typedName = input.owner.typedName.trim()
  const date = formatUploadSignedDate(input.signedAt)

  for (const field of inReadingOrder(input.fields.filter((candidate) => candidate.recipientKey === OWNER_RECIPIENT_KEY))) {
    const placed = place(field)
    switch (field.type) {
      case 'signature':
        if (!input.signatureImage || input.signatureImage.length === 0) {
          throw new Error('The owner-signed copy needs his saved signature image and there is none.')
        }
        stamps.push({ field: placed, value: { kind: 'image', png: input.signatureImage } })
        break
      case 'full_name':
        if (typedName.length === 0) throw new Error('The owner-signed copy needs his typed name.')
        stamps.push({ field: placed, value: { kind: 'text', text: typedName } })
        break
      case 'date_signed':
        stamps.push({ field: placed, value: { kind: 'text', text: date } })
        break
      case 'text': {
        const text = (field.value ?? '').trim()
        if (text.length === 0) {
          if (field.required) throw new Error('A required text field of the owner has no value.')
          break
        }
        stamps.push({ field: placed, value: { kind: 'text', text } })
        break
      }
      case 'checkbox': {
        const ticked = field.value === 'true'
        if (!ticked && field.required) throw new Error('A required tick box of the owner is not ticked.')
        stamps.push({ field: placed, value: { kind: 'tick', ticked } })
        break
      }
    }
  }
  return stamps
}

export async function buildOwnerSignedPdf(input: OwnerSignedInput): Promise<Buffer> {
  return stampFields({ pdf: input.original, pages: input.pages, stamps: ownerStamps(input) })
}

/** The same copy with the signers' empty boxes outlined, for the review step. Never stored or sent. */
export async function buildOwnerPreview(input: OwnerSignedInput): Promise<Buffer> {
  const outlines = inReadingOrder(input.fields.filter((field) => field.recipientKey !== OWNER_RECIPIENT_KEY)).map(place)
  return stampFields({ pdf: input.original, pages: input.pages, stamps: ownerStamps(input), outlines })
}
