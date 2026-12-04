import type { SigningDocumentStatus, SigningKind, SigningMethod, SigningPartyRole, SigningPartyStatus } from '@/lib/signing/types'
import { UPLOADED_STATUS_LABEL, UPLOADED_STATUS_TONE, uploadedDocumentStatus } from '@/lib/signing/uploads/status'

type Tone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'

/** How a signing document's status reads and looks, wherever it is listed. */
export const SIGNING_DOCUMENT_STATUS_LABEL: Record<SigningDocumentStatus, string> = {
  sent: 'Waiting to be signed',
  part_signed: 'Partly signed',
  completed: 'Signed',
  declined: 'Declined',
  voided: 'Withdrawn',
  expired: 'Expired',
  superseded: 'Replaced',
}

export const SIGNING_DOCUMENT_STATUS_TONE: Record<SigningDocumentStatus, Tone> = {
  sent: 'warning',
  part_signed: 'warning',
  completed: 'success',
  declined: 'danger',
  voided: 'neutral',
  expired: 'neutral',
  superseded: 'neutral',
}

/**
 * The label and tone for a document in a list or on a panel. An uploaded document is signed by
 * the owner at Send, so the database says "partly signed" from the first moment; its status
 * counts the outside signers only (uploadedDocumentStatus). Every other kind uses the maps above.
 */
export function signingDocumentStatusFor(
  document: { kind: SigningKind; status: SigningDocumentStatus },
  parties: Array<{ role: SigningPartyRole; status: SigningPartyStatus }>
): { label: string; tone: Tone } {
  if (document.kind === 'uploaded_document') {
    const status = uploadedDocumentStatus(document, parties)
    return { label: UPLOADED_STATUS_LABEL[status], tone: UPLOADED_STATUS_TONE[status] }
  }
  return { label: SIGNING_DOCUMENT_STATUS_LABEL[document.status], tone: SIGNING_DOCUMENT_STATUS_TONE[document.status] }
}

/** One signer's state within a document. */
export const SIGNING_PARTY_STATUS_LABEL: Record<SigningPartyStatus, string> = {
  pending: 'Not yet signed',
  signed: 'Signed',
  declined: 'Declined',
}

export const SIGNING_PARTY_STATUS_TONE: Record<SigningPartyStatus, Tone> = {
  pending: 'warning',
  signed: 'success',
  declined: 'danger',
}

/** How someone signed, in a few words for a list. The signing record spells it out in full. */
export const SIGNING_METHOD_LABEL: Record<SigningMethod, string> = {
  link: 'by email link',
  portal: 'in the staff portal',
  in_person: 'in person',
  sender: 'on sending',
}
