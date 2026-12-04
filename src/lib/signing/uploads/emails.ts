import type { SigningEmail } from '../emails'
import type { SigningBrand } from '../types'

/**
 * NOT BUILT YET (Release 2, stream F). Stubs with the final signatures so service.ts and the
 * other streams compile; each throws until stream F writes the body. Pure builders: they return
 * subject, text and HTML and send nothing. Brand rules: `staff` is Orange Jelly, `guest` is the
 * Anchor; neither email may carry the other business's name, colours or logo.
 */

const NOT_BUILT = 'Uploaded document emails are not built yet (Release 2, stream F).'

export interface UploadedRequestEmailInput {
  brand: SigningBrand
  recipientName: string
  title: string
  signingUrl: string
  /** ISO instant the link stops working. */
  expiresAt: string
  /** True for the 3 and 7 day chasers. */
  isReminder?: boolean
  /** The sender's name, from `context.upload.sender_name`; null when unknown. */
  senderName: string | null
  /** The owner's personal message, from `context.upload.message`; null when there is none. */
  message: string | null
}

/** The email a signer gets with their link (or the reminder, with `isReminder`). */
export function buildUploadedRequestEmail(_input: UploadedRequestEmailInput): SigningEmail {
  throw new Error(NOT_BUILT)
}

/** The reminder, wrapping the request email with the title and sender. */
export function buildUploadedReminderEmail(_input: UploadedRequestEmailInput): SigningEmail {
  throw new Error(NOT_BUILT)
}

export interface UploadedCompletedEmailInput {
  brand: SigningBrand
  recipientName: string
  title: string
  /** Set when the finished PDF is attached. */
  attached: boolean
  /** The secure copy link, set when the PDF is too large to attach. */
  copyUrl: string | null
}

/** A signer's copy of the finished document, attached or with the secure link. */
export function buildUploadedCompletedEmail(_input: UploadedCompletedEmailInput): SigningEmail {
  throw new Error(NOT_BUILT)
}

export interface UploadedOwnerCopyEmailInput {
  brand: SigningBrand
  title: string
  signerNames: string[]
  attached: boolean
  copyUrl: string | null
}

/** The owner's copy of the finished document (replaces the old sender notice for this kind). */
export function buildUploadedOwnerCopyEmail(_input: UploadedOwnerCopyEmailInput): SigningEmail {
  throw new Error(NOT_BUILT)
}

export interface UploadedWithdrawnEmailInput {
  brand: SigningBrand
  recipientName: string
  title: string
  senderName: string | null
  /** Why it was withdrawn, as the owner wrote it; null when none was given. */
  reason: string | null
}

/** The notice to a person who had already signed that the document was withdrawn. */
export function buildUploadedWithdrawnEmail(_input: UploadedWithdrawnEmailInput): SigningEmail {
  throw new Error(NOT_BUILT)
}
