import type { SigningDocumentStatus, SigningPartyStatus } from '@/lib/signing/types'

/**
 * What an uploaded document's status means to the owner. The owner signs before sending, so the
 * database says `part_signed` from the moment of Send; counting only the outside signers keeps
 * the list from saying "Partly signed" about a document nobody has seen.
 */
export type UploadedDocumentStatus = 'waiting' | 'part_signed' | 'completed' | 'declined' | 'voided' | 'expired' | 'superseded'

export function uploadedDocumentStatus(
  document: { status: SigningDocumentStatus },
  parties: Array<{ role: string; status: SigningPartyStatus }>
): UploadedDocumentStatus {
  if (document.status !== 'sent' && document.status !== 'part_signed') return document.status
  const outside = parties.filter((party) => party.role !== 'company')
  const signed = outside.filter((party) => party.status === 'signed').length
  // Nobody outside has signed: still waiting, whatever the database says about the owner.
  // Once one has, it is part signed until the document itself is completed.
  return signed === 0 ? 'waiting' : 'part_signed'
}

export const UPLOADED_STATUS_LABEL: Record<UploadedDocumentStatus, string> = {
  waiting: 'Waiting to be signed',
  part_signed: 'Partly signed',
  completed: 'Completed',
  declined: 'Declined',
  voided: 'Withdrawn',
  expired: 'Expired',
  superseded: 'Replaced',
}

export const UPLOADED_STATUS_TONE: Record<UploadedDocumentStatus, 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'> = {
  waiting: 'info',
  part_signed: 'warning',
  completed: 'success',
  declined: 'danger',
  voided: 'neutral',
  expired: 'neutral',
  superseded: 'neutral',
}
