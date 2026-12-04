import { COMPANY_DETAILS } from '@/lib/company-details'
import { formatDateInLondon } from '@/lib/dateUtils'
import type { SigningPartyContext, SigningPartyState } from '@/lib/signing/service'
import type { SigningBrand } from '@/lib/signing/types'
import { readUploadedContext } from './context'
import type { PageGeometry } from './types'
import { uploadedSignerAgreementText } from './wording'

/**
 * Everything the signer's page for an uploaded document needs, worked out on the server and
 * handed to the browser as plain data (no functions, so it can cross from a server component).
 * Pure: it reads nothing and sends nothing. The page decides the link's state and passes it in.
 */

export type UploadedSigningPhase = 'form' | 'signed' | 'declined' | 'blocked'

export interface UploadedSigningEndpoints {
  /** GET: the owner-signed PDF. Fetching it is what records that the document was served. */
  document: string
  /** GET: this person's own fields. Add `/<fieldId>` for the PUT that saves one. */
  fields: string
  /** POST: a PNG or JPEG signature, as a file or a data URL. */
  signatureImage: string
  /** POST: the signature itself. */
  complete: string
  /** POST: decline with a reason. */
  decline: string
}

export interface UploadedSigningModel {
  brand: SigningBrand
  title: string
  /** Who sent it, as the signer knows them. */
  senderName: string
  /** The owner's personal message, or null. */
  message: string | null
  recipientName: string
  /** "11 January 2027" */
  expiresOn: string
  /** True only when the owner said this person signs for a company. Job title and authority are asked of nobody else. */
  signingForCompany: boolean
  companyName: string | null
  /** A job title already on record for this person, to start the box with. */
  jobTitle: string | null
  /** The pages of the PDF at their displayed size. */
  pages: PageGeometry[]
  /** The exact words beside the agreement tick. Sent back with the signature and checked. */
  agreedText: string
  phase: UploadedSigningPhase
  /** Why there is nothing to sign, for `blocked`. */
  blockedMessage: string | null
  endpoints: UploadedSigningEndpoints
}

export const UPLOADED_PAGES_UNAVAILABLE_MESSAGE =
  'We could not open this document just now. Please try again in a few minutes, or reply to the email we sent you and we will help.'

export const UPLOADED_IDENTITY_UNAVAILABLE_MESSAGE =
  'We need to check something before this can be signed. Please reply to the email we sent you and we will help.'

/** The endpoints for one signing link. */
export function uploadedSigningEndpoints(token: string): UploadedSigningEndpoints {
  const base = `/api/sign/${token}`
  return {
    document: `${base}/document`,
    fields: `${base}/fields`,
    signatureImage: `${base}/signature-image`,
    complete: `${base}/complete`,
    decline: `${base}/decline`,
  }
}

export function buildUploadedSigningModel(input: {
  context: SigningPartyContext
  /** The result of `resolveSigningPartyState(context, 'link')`. */
  state: SigningPartyState
  /** `messageForState(state)`: the plain reason when the link cannot be used. */
  blockedMessage: string | null
  /** Page geometry of the PDF, read from the draft the document was sent from. Empty when it could not be read. */
  pages: PageGeometry[]
  token: string
}): UploadedSigningModel {
  const { party, document } = input.context
  const upload = readUploadedContext(document.context)
  const brandName = document.brand === 'guest' ? COMPANY_DETAILS.tradingName : COMPANY_DETAILS.legalName

  let phase: UploadedSigningPhase
  let blockedMessage: string | null = null
  if (input.state === 'signed') phase = 'signed'
  else if (input.state === 'declined') phase = 'declined'
  else if (input.state === 'ready' && input.pages.length === 0) {
    phase = 'blocked'
    blockedMessage = UPLOADED_PAGES_UNAVAILABLE_MESSAGE
  } else if (input.state === 'ready') phase = 'form'
  else {
    phase = 'blocked'
    blockedMessage = input.state === 'needs_identity_check' ? UPLOADED_IDENTITY_UNAVAILABLE_MESSAGE : input.blockedMessage
  }

  // The company details only matter to someone who will be asked for them.
  const signingForCompany = party.signing_for_company && Boolean(party.company_name?.trim())

  return {
    brand: document.brand,
    title: document.title,
    senderName: upload?.sender_name ?? brandName,
    message: phase === 'form' ? upload?.message ?? null : null,
    recipientName: party.name,
    expiresOn: formatDateInLondon(party.token_expires_at ?? document.expires_at, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }),
    signingForCompany,
    companyName: signingForCompany ? party.company_name?.trim() ?? null : null,
    jobTitle: signingForCompany ? party.job_title : null,
    pages: phase === 'form' ? input.pages : [],
    agreedText: uploadedSignerAgreementText(document.title),
    phase,
    blockedMessage,
    endpoints: uploadedSigningEndpoints(input.token),
  }
}
