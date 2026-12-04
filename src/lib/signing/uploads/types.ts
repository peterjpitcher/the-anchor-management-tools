import type { SigningBrand } from '@/lib/signing/types'

export const UPLOADED_DOCUMENT_KIND = 'uploaded_document' as const
export const SIGNING_UPLOAD_SUBJECT = 'signing_upload' as const
export const UPLOADED_SERIES_KEY = 'uploaded_document' as const

export const UPLOAD_FIELD_TYPES = ['signature', 'full_name', 'date_signed', 'text', 'checkbox'] as const
export type UploadFieldType = (typeof UPLOAD_FIELD_TYPES)[number]

/** Roles an outside signer can have. 'company' is only ever the owner. */
export const UPLOAD_SIGNER_ROLES = ['client', 'supplier', 'customer'] as const
export type UploadSignerRole = (typeof UPLOAD_SIGNER_ROLES)[number]

/** Fields assigned to the owner use this recipient key. */
export const OWNER_RECIPIENT_KEY = 'owner' as const

export const TEXT_FIELD_PRESETS = ['Company name', 'Company number', 'VAT number', 'Registered address', 'Job title'] as const

export type SignatureStyle = 'image' | 'typed' | 'drawn'
export type PageRotation = 0 | 90 | 180 | 270

/** A fraction of the DISPLAYED page (rotation and crop box applied), measured from its top-left. */
export interface FractionRect { x: number; y: number; width: number; height: number }

/** One page, read by pdf-lib on the server. Points (1/72 inch). */
export interface PageGeometry {
  /** 1-based. */
  page: number
  /** The crop box in PDF user space (unrotated), already intersected with the media box. */
  cropBox: { x: number; y: number; width: number; height: number }
  rotation: PageRotation
  /** Displayed size: crop width and height, swapped when rotation is 90 or 270. */
  width: number
  height: number
}

export interface DraftRecipient {
  /** Stable uuid made in the browser when the person is added. Fields point at it. */
  key: string
  name: string
  email: string
  role: UploadSignerRole
  signingForCompany: boolean
  /** Required when signingForCompany is true. */
  companyName: string | null
  /** 1-based position in the list. Used for colours and display; signing is parallel. */
  order: number
  /** Set when picked from the linked client's contacts (Release 3). */
  contactId?: string | null
}

export interface DraftField {
  /** uuid made in the browser. Becomes signing_fields.id at Send. */
  id: string
  /** A DraftRecipient.key or OWNER_RECIPIENT_KEY. */
  recipientKey: string
  type: UploadFieldType
  /** Text fields: the label shown to the filler. Others: null. */
  label: string | null
  required: boolean
  page: number
  x: number
  y: number
  width: number
  height: number
  /** Only the owner's text and tick fields carry a value in the draft (set at step 4). */
  value: string | null
}

export interface DraftOwnerSignature {
  signedAt: string
  typedName: string
  /** The exact words he agreed to. */
  agreedText: string
  ip: string | null
  userAgent: string | null
  city: string | null
  region: string | null
  country: string | null
  /** SHA-256 of the saved signature image used (null when he has no signature field). */
  signatureImageSha256: string | null
  /** What he signed: fingerprints taken at step 4. Send refuses if either has moved. */
  originalSha256: string
  fieldsSha256: string
}

export interface UploadDraft {
  id: string
  seriesId: string
  title: string
  brand: SigningBrand
  message: string | null
  vendorId: string | null
  originalPdfPath: string | null
  originalSha256: string | null
  pageCount: number | null
  pages: PageGeometry[]
  recipients: DraftRecipient[]
  fields: DraftField[]
  ownerSignedAt: string | null
  ownerSignature: DraftOwnerSignature | null
  sentDocumentId: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export type UploadListFilter = 'drafts' | 'out' | 'completed' | 'closed'

export interface UploadListRow {
  draftId: string
  seriesId: string
  title: string
  brand: SigningBrand
  /** Version number within the series (1 for a first version). */
  version: number
  documentId: string | null
  /** Draft rows: 'draft'. Sent rows: the output of uploadedDocumentStatus(). */
  status: 'draft' | 'waiting' | 'part_signed' | 'completed' | 'declined' | 'voided' | 'expired' | 'superseded'
  signerNames: string[]
  signedCount: number
  signerCount: number
  updatedAt: string
  expiresAt: string | null
  vendorName: string | null
}

/** What a signer is shown for one of their own fields. Never another signer's. */
export interface SignerField {
  id: string
  type: UploadFieldType
  label: string | null
  required: boolean
  page: number
  x: number
  y: number
  width: number
  height: number
  value: string | null
}

export type ActionResult<T = undefined> = { success?: boolean; error?: string; code?: UploadErrorCode; data?: T }

export type UploadErrorCode =
  | 'not_pdf' | 'too_large' | 'too_many_pages' | 'password_protected' | 'unreadable'
  | 'stale' | 'sent' | 'no_file' | 'not_signed_off' | 'signoff_stale'
  | 'missing_signature_field' | 'invalid_fields' | 'invalid_recipients'
  | 'no_saved_signature' | 'image_invalid' | 'image_too_large'
  | 'forbidden' | 'not_found'
