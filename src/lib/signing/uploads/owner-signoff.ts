import { createAdminClient } from '@/lib/supabase/admin'
import { reportWriteError } from '@/lib/supabase/settle-write'
import { isAcceptableTypedName } from '@/lib/signing/agreement-text'
import type { SigningEvidence } from '@/lib/signing/types'
import { getDraft, mapDraftRow, UPLOAD_ERROR_MESSAGES, type DraftOutcome } from './drafts'
import { checkDraftFields, fieldsFingerprintInput } from './fields'
import { MAX_TEXT_VALUE_LENGTH } from './limits'
import { getSavedSignatureRecord } from './saved-signature'
import { isUuid, sha256Hex } from './storage'
import { OWNER_RECIPIENT_KEY, type DraftField, type DraftOwnerSignature, type UploadDraft, type UploadErrorCode } from './types'
import { uploadedOwnerAgreementText } from './wording'

/**
 * Step 4 of the preparation screen: the owner signs his own part (spec 3.1). Server only.
 *
 * His text and tick values, the time, his typed name, the exact words he agreed to, his address
 * and device, and the fingerprints of the file and the fields he signed are written in ONE update
 * guarded by the `updated_at` he saw. The database trigger clears the sign-off whenever the title,
 * brand, file, pages, people or fields change in a later update, so what is held here can only
 * ever describe the exact PDF and fields that Send will use. Fields and sign-off are never saved
 * in two updates: a gap between them would be a draft whose fields say one thing and whose
 * sign-off another.
 */

const TABLE = 'signing_upload_drafts'
/** The same column list drafts.ts reads, repeated here because that file does not export it. */
const DRAFT_SELECT_COLUMNS =
  'id, series_id, title, brand, message, vendor_id, original_pdf_path, original_sha256, page_count, pages, recipients, fields, owner_signed_at, owner_signature, sent_document_id, created_by, created_at, updated_at'
const GENERIC_FAILURE = 'Something went wrong on our side and nothing was saved. Please try again.'

function failCode<T = never>(code: UploadErrorCode): DraftOutcome<T> {
  return { ok: false, code, message: UPLOAD_ERROR_MESSAGES[code] }
}

function fail<T = never>(message: string, code?: UploadErrorCode): DraftOutcome<T> {
  return code ? { ok: false, code, message } : { ok: false, message }
}

/** The fingerprint of a field list, as held in `DraftOwnerSignature.fieldsSha256`. One definition for sign-off and Send. */
export function fieldsFingerprint(fields: DraftField[]): string {
  return sha256Hex(Buffer.from(fieldsFingerprintInput(fields), 'utf-8'))
}

/**
 * The draft's fields with the owner's own values applied, or the first plain-language problem.
 * Only the owner's text and tick fields carry a value; a value for anything else is refused, and
 * so is a required one left empty. A tick box always ends up 'true' or 'false'.
 */
export function applyOwnerValues(
  fields: DraftField[],
  values: Record<string, string>
): { ok: true; fields: DraftField[] } | { ok: false; message: string } {
  const ownerValueFields = new Map<string, DraftField>()
  for (const field of fields) {
    if (field.recipientKey === OWNER_RECIPIENT_KEY && (field.type === 'text' || field.type === 'checkbox')) {
      ownerValueFields.set(field.id, field)
    }
  }
  for (const id of Object.keys(values)) {
    if (!ownerValueFields.has(id)) return { ok: false, message: 'One of the values is for a field that is not yours to fill in.' }
  }

  const next: DraftField[] = []
  for (const field of fields) {
    if (!ownerValueFields.has(field.id)) {
      // Anything that is not the owner's own text or tick field carries no value before Send.
      next.push({ ...field, value: null })
      continue
    }
    const raw = values[field.id]
    if (field.type === 'checkbox') {
      if (raw !== undefined && raw !== 'true' && raw !== 'false') return { ok: false, message: 'A tick box can only be ticked or not.' }
      const ticked = raw === 'true'
      if (field.required && !ticked) return { ok: false, message: `Tick "${field.label?.trim() || 'the box'}" before signing.` }
      next.push({ ...field, value: ticked ? 'true' : 'false' })
      continue
    }
    const text = (raw ?? '').trim()
    if (text.length > MAX_TEXT_VALUE_LENGTH) {
      return { ok: false, message: `A value can be at most ${MAX_TEXT_VALUE_LENGTH} characters.` }
    }
    if (field.required && text.length === 0) return { ok: false, message: `Fill in "${field.label?.trim() || 'the text field'}" before signing.` }
    next.push({ ...field, value: text.length > 0 ? text : null })
  }
  return { ok: true, fields: next }
}

/** Why a draft cannot be signed off or sent as it stands, as a code and plain words; null when fine. */
export function draftReadinessProblem(draft: UploadDraft, ownerHasSavedSignature: boolean): { code: UploadErrorCode; message: string } | null {
  if (draft.sentDocumentId) return { code: 'sent', message: UPLOAD_ERROR_MESSAGES.sent }
  if (!draft.originalPdfPath || !draft.originalSha256 || !draft.pageCount) return { code: 'no_file', message: UPLOAD_ERROR_MESSAGES.no_file }
  if (draft.recipients.length === 0) return { code: 'invalid_recipients', message: 'Add at least one person to sign.' }
  for (const recipient of draft.recipients) {
    if (!recipient.name.trim()) return { code: 'invalid_recipients', message: 'Every signer needs a name.' }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient.email.trim())) {
      return { code: 'invalid_recipients', message: `${recipient.name.trim()} needs a valid email address.` }
    }
    if (recipient.signingForCompany && !recipient.companyName?.trim()) {
      return { code: 'invalid_recipients', message: `${recipient.name.trim()} signs for a company, so the company name is needed.` }
    }
  }
  const blocking = checkDraftFields({
    fields: draft.fields,
    recipients: draft.recipients,
    pageCount: draft.pageCount,
    ownerHasSavedSignature,
  }).filter((problem) => problem.blocking)
  if (blocking.length > 0) {
    // A signer with no signature field is the one problem with its own code.
    const missingSignature = blocking.find((problem) => problem.fieldId === null && problem.recipientKey !== null)
    if (missingSignature) return { code: 'missing_signature_field', message: missingSignature.message }
    return { code: 'invalid_fields', message: blocking[0].message }
  }
  return null
}

export interface SignOffInput {
  draftId: string
  expectedUpdatedAt: string
  userId: string
  typedName: string
  agreedText: string
  values: Record<string, string>
  evidence: SigningEvidence
}

export async function signOffDraft(input: SignOffInput): Promise<DraftOutcome<UploadDraft>> {
  if (!isUuid(input.draftId)) return failCode('not_found')
  if (typeof input.expectedUpdatedAt !== 'string' || input.expectedUpdatedAt.length === 0) return failCode('stale')

  const current = await getDraft(input.draftId)
  if (!current.ok) return current
  const draft = current.data
  if (draft.sentDocumentId) return failCode('sent')
  if (draft.updatedAt !== input.expectedUpdatedAt) return failCode('stale')

  // The saved image is looked up first because "he has a signature field and no saved image" is a
  // refusal of its own, and the sign-off records which image he signed with.
  const hasOwnSignatureField = draft.fields.some((field) => field.recipientKey === OWNER_RECIPIENT_KEY && field.type === 'signature')
  let savedSignatureSha: string | null = null
  const saved = await getSavedSignatureRecord(input.userId)
  if (!saved.ok) return fail(saved.message)
  if (saved.data) savedSignatureSha = saved.data.sha256

  const problem = draftReadinessProblem(draft, savedSignatureSha !== null)
  if (problem) return fail(problem.message, problem.code)
  if (hasOwnSignatureField && !savedSignatureSha) return failCode('no_saved_signature')

  const typedName = input.typedName.replace(/\s+/g, ' ').trim()
  if (!isAcceptableTypedName(typedName)) return fail('Type your full name to sign.')

  // The words are compared as they would be built now, so a title changed under him is caught.
  if (input.agreedText !== uploadedOwnerAgreementText(draft.title)) {
    return fail('The wording you agreed to is out of date. Reload the page and sign again.', 'stale')
  }

  const applied = applyOwnerValues(draft.fields, input.values)
  if (!applied.ok) return fail(applied.message, 'invalid_fields')

  const signedAt = new Date().toISOString()
  const ownerSignature: DraftOwnerSignature = {
    signedAt,
    typedName,
    agreedText: input.agreedText,
    ip: input.evidence.ip,
    userAgent: input.evidence.userAgent,
    city: input.evidence.city,
    region: input.evidence.region,
    country: input.evidence.country,
    signatureImageSha256: hasOwnSignatureField ? savedSignatureSha : null,
    originalSha256: draft.originalSha256 as string,
    fieldsSha256: fieldsFingerprint(applied.fields),
  }

  const { data, error } = await createAdminClient()
    .from('signing_upload_drafts')
    .update({
      fields: applied.fields,
      owner_signed_at: signedAt,
      owner_signature: ownerSignature,
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.draftId)
    .eq('updated_at', input.expectedUpdatedAt)
    .is('sent_document_id', null)
    .select(DRAFT_SELECT_COLUMNS)
    .maybeSingle()
  if (error) {
    reportWriteError(error, { table: TABLE, what: 'Recording the owner sign-off', ids: { draftId: input.draftId } })
    return fail(GENERIC_FAILURE)
  }
  if (!data) {
    // Nothing matched: it was sent, deleted or changed since he loaded it.
    const again = await getDraft(input.draftId)
    if (!again.ok) return again
    return again.data.sentDocumentId ? failCode('sent') : failCode('stale')
  }
  const mapped = mapDraftRow(data as Parameters<typeof mapDraftRow>[0])
  return mapped ? { ok: true, data: mapped } : fail(GENERIC_FAILURE)
}
