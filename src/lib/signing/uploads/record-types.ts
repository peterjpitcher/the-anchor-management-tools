import type { SigningDocumentSummary } from '@/lib/signing/service'
import type { SigningBrand, SigningEventRow, SigningFieldRow, SigningPartyRole } from '@/lib/signing/types'
import type { UploadedDocumentStatus } from './status'
import type { DraftRecipient, PageGeometry } from './types'

/**
 * What the record view of a sent uploaded document shows (`getUploadedDocumentRecord`, plan B.5).
 * Types only, so a client component can import it. Built on the server by Release 2 stream E;
 * read by the record view (stream E) and by anything that links to a sent document.
 *
 * Nothing here carries a token or a token hash: the summary's parties are already stripped, and
 * a signer's link is never shown again once sent.
 */

/** The parts of the draft a sent document's record still needs. The draft itself is frozen once sent. */
export interface UploadedRecordDraft {
  id: string
  seriesId: string
  title: string
  brand: SigningBrand
  /** The owner's personal message to the signers, or null. */
  message: string | null
  /** The OJ Projects client the document is linked to (Release 3), or null. */
  vendorId: string | null
  pageCount: number
  pages: PageGeometry[]
  recipients: DraftRecipient[]
  ownerSignedAt: string | null
  createdAt: string
}

/** A placed field with its stored value and whose it is. Values are the signers' own, shown to the owner only. */
export interface UploadedRecordField extends SigningFieldRow {
  partyName: string
  partyRole: SigningPartyRole
}

/** A trail entry with the person's name beside it (null for an event that belongs to no one). */
export interface UploadedRecordEvent extends SigningEventRow {
  partyName: string | null
}

/** One version in the document's series, newest first in `UploadedDocumentRecord.versions`. */
export interface UploadedRecordVersion {
  draftId: string
  /** Null for a draft that was never sent. */
  documentId: string | null
  version: number
  status: UploadedDocumentStatus | 'draft'
  sentAt: string | null
  completedAt: string | null
  /** True for the version this record is about. */
  isThis: boolean
}

export interface UploadedDocumentRecord {
  draft: UploadedRecordDraft
  /** The sent document with its parties (token hashes already removed). */
  document: SigningDocumentSummary
  /** `uploadedDocumentStatus(document, parties)`: what the badge says. */
  status: UploadedDocumentStatus
  fields: UploadedRecordField[]
  /** Oldest first. */
  events: UploadedRecordEvent[]
  versions: UploadedRecordVersion[]
}
