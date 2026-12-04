import { randomUUID } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { reportWriteError, settleWrite } from '@/lib/supabase/settle-write'
import { signingKindOptions } from '@/lib/signing/kinds'
import { alertSigningFault, insertEvent, type AdminClient } from '@/lib/signing/internal'
import { sendSigningLinkEmail, type PartyDelivery } from '@/lib/signing/service'
import { generateSigningToken, hashSigningToken } from '@/lib/signing/tokens'
import { SIGNING_OPEN_STATUSES, type SigningDocumentRow, type SigningPartyRow } from '@/lib/signing/types'
import { buildUploadedContext } from './context'
import { formatUploadSignedDate } from './dates'
import { getDraft, UPLOAD_ERROR_MESSAGES } from './drafts'
import { applyOwnerValues, draftReadinessProblem, fieldsFingerprint } from './owner-signoff'
import { buildOwnerSignedPdf } from './owner-signed'
import { readOwnerSignatureImage, storeOwnerSignatureCopy } from './ownership'
import {
  isPathOwnedByDraft,
  isUuid,
  ownerSignedPdfPath,
  readObject,
  removeObjects,
  sha256Hex,
  uploadFolderOf,
  writeObject,
} from './storage'
import {
  OWNER_RECIPIENT_KEY,
  SIGNING_UPLOAD_SUBJECT,
  UPLOADED_DOCUMENT_KIND,
  UPLOADED_SERIES_KEY,
  type DraftRecipient,
  type UploadDraft,
  type UploadErrorCode,
} from './types'
import { uploadedOwnerAgreementText } from './wording'
import type { SigningEvidence } from '@/lib/signing/types'

/**
 * Send: the one operation that turns a signed-off draft into a live document (plan A.8, spec 9).
 * Server only. The caller has already passed requireSigningUploadsAdmin().
 *
 * Order, and what a failure at each step leaves behind:
 *
 *   1. Check the draft: unsent, current, signed off against exactly this file and these fields,
 *      every signer has a signature field, the saved image still is the one he signed with, the
 *      stored original still matches its fingerprint.            Failure: nothing written at all.
 *   2. Build the owner-signed PDF in memory.                      Failure: nothing written.
 *   3. Upload document.pdf and the owner's signature image.       Failure: objects removed.
 *   4. Insert the document row (status sent).                     Failure: objects removed.
 *   5. Insert all parties (owner first, method sender later, then each signer with a link), then
 *      all fields. Every party exists before the owner signs, or the live function would complete
 *      the document on his signature alone.                       Failure from here: the document is
 *      voided, the draft stays editable and unlinked, the owner is told, an alert is raised.
 *      Fields can never be deleted, so nothing is ever repaired: the whole attempt is abandoned
 *      and the next Send makes a fresh document.
 *   6. Record the owner's signature (signing_record_upload_signature, method sender).
 *   7. Read his date fields back and compare them with the date stamped into the PDF. They differ
 *      only when the database's clock crossed London midnight between the stamp and the signature:
 *      the attempt is voided and he presses Send again.
 *   8. Link the draft (`sent_document_id`), conditional on it still being unsent and unchanged.
 *      This is the commit point: the draft is read-only from here and cannot be unlinked. A
 *      second send of the same draft loses here, voids its own document and never emails anyone.
 *   9. Void earlier unsigned versions in the series. Done after the commit, not before, so a send
 *      that loses step 8 can never void the winner's live document. A failure is reported, not
 *      fatal (createSigningRequest behaves the same).
 *  10. Email each signer's link, one by one, recording a `sent` event each. A failed email does not
 *      undo the document; it is reported in `deliveries` and raised as an alert.
 */

const TABLE_DOCUMENTS = 'signing_documents'
const DAY_MS = 24 * 60 * 60 * 1000

const NOT_SENT = 'The document was not sent. Nothing has gone to the signers and your draft is unchanged, so you can press Send again. If it keeps failing, tell support.'
const NOT_SENT_NOT_WITHDRAWN =
  'The document was not sent, but the half-made copy could not be withdrawn. Withdraw it from the Signatures list before you try again.'

export interface SendUser {
  userId: string
  email: string | null
}

export interface SendInput {
  draftId: string
  expectedUpdatedAt: string
  user: SendUser
  /** Kept for the audit trail of this request; the sign-off's own evidence is what the signature records. */
  evidence: SigningEvidence
}

export type SendOutcome =
  | { ok: true; data: { documentId: string; deliveries: PartyDelivery[] } }
  | { ok: false; code?: UploadErrorCode; message: string }

function failWith(message: string, code?: UploadErrorCode): SendOutcome {
  return code ? { ok: false, code, message } : { ok: false, message }
}

function failCode(code: UploadErrorCode): SendOutcome {
  return failWith(UPLOAD_ERROR_MESSAGES[code], code)
}

/** Withdraws a document this attempt made. Never throws. False means it may still look live. */
async function withdrawAttempt(admin: AdminClient, documentId: string, userId: string, reason: string): Promise<boolean> {
  const now = new Date().toISOString()
  const withdrawn = await settleWrite(
    admin
      .from(TABLE_DOCUMENTS)
      .update({ status: 'voided', voided_at: now, voided_by: userId, void_reason: reason, updated_at: now })
      .eq('id', documentId)
      .in('status', [...SIGNING_OPEN_STATUSES]),
    {
      table: TABLE_DOCUMENTS,
      what: 'Withdrawing an uploaded document whose send failed',
      ids: { documentId },
      note: 'the document may still look live',
    }
  )
  if (!withdrawn) return false
  try {
    await insertEvent(admin, { documentId, event: 'voided', actorUserId: userId, meta: { reason } })
  } catch (error) {
    // The document is voided; only its trail entry is missing. Reported, not fatal.
    await alertSigningFault('could not record the withdrawal of a failed send', error, { documentId })
  }
  return true
}

export async function sendUploadedDocument(input: SendInput): Promise<SendOutcome> {
  const { draftId, user } = input
  if (!isUuid(draftId)) return failCode('not_found')
  if (typeof input.expectedUpdatedAt !== 'string' || input.expectedUpdatedAt.length === 0) return failCode('stale')

  // ----- 1. Check the draft ------------------------------------------------------------------
  const loaded = await getDraft(draftId)
  if (!loaded.ok) return failWith(loaded.message, loaded.code)
  const draft: UploadDraft = loaded.data
  if (draft.sentDocumentId) return failCode('sent')
  if (draft.updatedAt !== input.expectedUpdatedAt) return failCode('stale')

  const owner = draft.ownerSignature
  if (!draft.ownerSignedAt || !owner) return failCode('not_signed_off')

  const hasOwnSignatureField = draft.fields.some((field) => field.recipientKey === OWNER_RECIPIENT_KEY && field.type === 'signature')
  const problem = draftReadinessProblem(draft, true)
  if (problem) return failWith(problem.message, problem.code)

  // What he signed must still be what is about to go: the file, the fields with his values and the words.
  if (
    owner.originalSha256 !== draft.originalSha256 ||
    owner.fieldsSha256 !== fieldsFingerprint(draft.fields) ||
    owner.agreedText !== uploadedOwnerAgreementText(draft.title)
  ) {
    return failCode('signoff_stale')
  }
  // His own required text and tick fields must hold values (they do, unless something wrote around the action).
  const ownerValues: Record<string, string> = {}
  for (const field of draft.fields) {
    if (field.recipientKey === OWNER_RECIPIENT_KEY && (field.type === 'text' || field.type === 'checkbox') && field.value !== null) {
      ownerValues[field.id] = field.value
    }
  }
  const valuesCheck = applyOwnerValues(draft.fields, ownerValues)
  if (!valuesCheck.ok) return failWith(valuesCheck.message, 'invalid_fields')

  const originalPath = draft.originalPdfPath as string
  const originalSha = draft.originalSha256 as string
  if (!isPathOwnedByDraft(originalPath, draftId)) {
    await alertSigningFault('uploaded document draft points outside its own folder', new Error('foreign path'), { draftId })
    return failWith(NOT_SENT)
  }

  let signatureImage: Buffer | null = null
  let signatureImageSha: string | null = null
  if (hasOwnSignatureField) {
    if (!owner.signatureImageSha256) return failCode('signoff_stale')
    const image = await readOwnerSignatureImage(user.userId, owner.signatureImageSha256)
    if (!image.ok) {
      if (image.reason === 'none') return failCode('no_saved_signature')
      if (image.reason === 'changed') return failWith('Your saved signature changed after you signed. Sign again.', 'signoff_stale')
      await alertSigningFault('could not read the owner signature image at send', new Error('read failed'), { draftId })
      return failWith(NOT_SENT)
    }
    signatureImage = image.png
    signatureImageSha = image.sha256
  }

  const original = await readObject(originalPath, originalSha)
  if (!original.ok) {
    await alertSigningFault('could not read the uploaded original at send', new Error(`original ${original.reason}`), { draftId, reason: original.reason })
    return failWith(NOT_SENT)
  }
  // The raw upload sits beside the processed original; its fingerprint goes on the record.
  const folder = uploadFolderOf(originalPath, draftId)
  const raw = folder ? await readObject(`${folder}/uploaded.pdf`) : ({ ok: false, reason: 'failed' } as const)
  if (!raw.ok) {
    await alertSigningFault('could not read the raw upload at send', new Error(`raw upload ${raw.reason}`), { draftId, reason: raw.reason })
    return failWith(NOT_SENT)
  }

  // ----- 2. Build the owner-signed PDF in memory ---------------------------------------------
  const signedAt = new Date()
  // The date stamped into the PDF. Step 7 checks the database wrote the same one.
  const stampedDate = formatUploadSignedDate(signedAt)
  let ownerSigned: Buffer
  try {
    ownerSigned = await buildOwnerSignedPdf({
      original: original.bytes,
      pages: draft.pages,
      fields: draft.fields,
      owner: { typedName: owner.typedName },
      signedAt,
      signatureImage,
    })
    if (!ownerSigned || ownerSigned.length === 0) throw new Error('The owner-signed PDF came back empty')
  } catch (error) {
    await alertSigningFault('could not build the owner-signed PDF', error, { draftId })
    return failWith(NOT_SENT)
  }
  const sourceSha = sha256Hex(ownerSigned)

  const admin = createAdminClient()
  const documentId = randomUUID()
  const ownerPartyId = randomUUID()
  const signerParties = new Map<string, { id: string; recipient: DraftRecipient; rawToken: string }>()
  for (const recipient of draft.recipients) {
    signerParties.set(recipient.key, { id: randomUUID(), recipient, rawToken: generateSigningToken() })
  }

  // ----- 3. Upload document.pdf and the owner's signature image ------------------------------
  const documentPath = ownerSignedPdfPath(draft.seriesId, documentId)
  const storedPaths: string[] = []
  const discardStored = async (): Promise<void> => {
    if (storedPaths.length > 0) await removeObjects(storedPaths)
  }
  const wrote = await writeObject(documentPath, ownerSigned, { contentType: 'application/pdf' })
  if (!wrote.ok) {
    await alertSigningFault('could not store the owner-signed PDF', new Error('storage write failed'), { draftId, documentId })
    return failWith(NOT_SENT)
  }
  storedPaths.push(documentPath)

  let ownerImagePath: string | null = null
  if (signatureImage && signatureImageSha) {
    const copy = await storeOwnerSignatureCopy({
      seriesId: draft.seriesId,
      documentId,
      ownerPartyId,
      png: signatureImage,
      sha256: signatureImageSha,
    })
    if (!copy.ok) {
      await discardStored()
      await alertSigningFault('could not store the owner signature image', new Error('storage write failed'), { draftId, documentId })
      return failWith(NOT_SENT)
    }
    ownerImagePath = copy.path
    storedPaths.push(copy.path)
  }

  // ----- 4. Insert the document --------------------------------------------------------------
  const options = signingKindOptions(UPLOADED_DOCUMENT_KIND)
  const sentAtIso = signedAt.toISOString()
  const expiresAt = new Date(signedAt.getTime() + options.linkExpiryDays * DAY_MS).toISOString()

  const { data: latest, error: latestError } = await admin
    .from(TABLE_DOCUMENTS)
    .select('id, version')
    .eq('subject_type', SIGNING_UPLOAD_SUBJECT)
    .eq('subject_id', draft.seriesId)
    .eq('series_key', UPLOADED_SERIES_KEY)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (latestError) {
    reportWriteError(latestError, { table: TABLE_DOCUMENTS, what: 'Reading earlier versions before Send', ids: { draftId } })
    await discardStored()
    await alertSigningFault('could not read earlier versions at send', new Error(latestError.message), { draftId })
    return failWith(NOT_SENT)
  }
  const previous = (latest as { id: string; version: number } | null) ?? null
  const version = (previous?.version ?? 0) + 1

  const { data: insertedDocument, error: documentError } = await admin
    .from(TABLE_DOCUMENTS)
    .insert({
      id: documentId,
      kind: UPLOADED_DOCUMENT_KIND,
      mode: 'sign',
      brand: draft.brand,
      title: draft.title,
      summary: null,
      subject_type: SIGNING_UPLOAD_SUBJECT,
      subject_id: draft.seriesId,
      series_key: UPLOADED_SERIES_KEY,
      version,
      supersedes_id: previous?.id ?? null,
      context: buildUploadedContext({
        draft_id: draftId,
        message: draft.message?.trim() ? draft.message.trim() : null,
        sender_name: owner.typedName,
        original_sha256: originalSha,
        uploaded_sha256: raw.sha256,
        page_count: draft.pageCount as number,
        owner_party_id: ownerPartyId,
      }),
      status: 'sent',
      source_pdf_path: documentPath,
      source_sha256: sourceSha,
      expires_at: expiresAt,
      sent_at: sentAtIso,
      created_by: user.userId,
    })
    .select('*')
    .single()
  if (documentError || !insertedDocument) {
    const detail = documentError ?? { message: 'no row returned' }
    reportWriteError(detail, { table: TABLE_DOCUMENTS, what: 'Recording the uploaded document', ids: { draftId, documentId } })
    await discardStored()
    await alertSigningFault('could not record the uploaded document', new Error(detail.message), { draftId, documentId })
    const clash = (detail as { code?: string | null }).code === '23505'
    return failWith(clash ? 'Another version of this document was sent at the same moment. Check the list, then try again.' : NOT_SENT)
  }
  const document = insertedDocument as SigningDocumentRow

  // From here a failure voids the document: it exists, and fields can never be deleted.
  const abort = async (stage: string, error: unknown, message?: string, code?: UploadErrorCode): Promise<SendOutcome> => {
    await alertSigningFault(`uploaded document send failed at ${stage}`, error, { draftId, documentId })
    const withdrawn = await withdrawAttempt(admin, documentId, user.userId, `Send failed at ${stage}`)
    if (!withdrawn) return failWith(NOT_SENT_NOT_WITHDRAWN)
    return failWith(message ?? NOT_SENT, code)
  }

  // ----- 5. Parties, then fields -------------------------------------------------------------
  // ONE bulk insert, so every row carries exactly the same keys with explicit values. PostgREST
  // fills a key that is missing from some rows with NULL, which overrides the column default and
  // trips NOT NULL (it did, on identity_check, for the owner row). Keep this list, and the case in
  // scripts/testing/signing-upload-postgres.py ("send.ts party and field rows"), in step.
  const partyRow = (row: {
    id: string
    role: string
    name: string
    email: string | null
    authUserId: string | null
    hashedToken: string | null
    tokenExpiresAt: string | null
    signingForCompany: boolean
    companyName: string | null
  }): Record<string, unknown> => ({
    id: row.id,
    document_id: documentId,
    role: row.role,
    name: row.name,
    email: row.email,
    auth_user_id: row.authUserId,
    hashed_token: row.hashedToken,
    token_expires_at: row.tokenExpiresAt,
    identity_check: 'none',
    identity_check_failures: 0,
    signing_for_company: row.signingForCompany,
    company_name: row.companyName,
    status: 'pending',
    authority_confirmed: false,
    reminder_count: 0,
  })
  const partyRows: Array<Record<string, unknown>> = [
    partyRow({
      id: ownerPartyId,
      role: 'company',
      name: owner.typedName,
      email: null,
      authUserId: user.userId,
      hashedToken: null,
      tokenExpiresAt: null,
      signingForCompany: false,
      companyName: null,
    }),
    ...[...signerParties.values()].map(({ id, recipient, rawToken }) =>
      partyRow({
        id,
        role: recipient.role,
        name: recipient.name.trim(),
        email: recipient.email.trim(),
        authUserId: null,
        hashedToken: hashSigningToken(rawToken),
        tokenExpiresAt: expiresAt,
        signingForCompany: recipient.signingForCompany,
        companyName: recipient.signingForCompany ? (recipient.companyName?.trim() ?? null) : null,
      })
    ),
  ]
  const { data: insertedParties, error: partiesError } = await admin.from('signing_parties').insert(partyRows).select('*')
  if (partiesError || !insertedParties || insertedParties.length !== partyRows.length) {
    const detail = partiesError ?? { message: 'row count mismatch' }
    reportWriteError(detail, { table: 'signing_parties', what: 'Recording the signers of an uploaded document', ids: { documentId } })
    return abort('recording the signers', new Error(detail.message))
  }

  const partyIdFor = (recipientKey: string): string | null =>
    recipientKey === OWNER_RECIPIENT_KEY ? ownerPartyId : (signerParties.get(recipientKey)?.id ?? null)
  const fieldRows: Array<Record<string, unknown>> = []
  for (const field of draft.fields) {
    const partyId = partyIdFor(field.recipientKey)
    if (!partyId) return abort('placing the fields', new Error('A field points at nobody'))
    const isOwnerValue = field.recipientKey === OWNER_RECIPIENT_KEY && (field.type === 'text' || field.type === 'checkbox')
    const value = isOwnerValue ? field.value : null
    fieldRows.push({
      // A fresh id on every attempt: a voided attempt keeps its field rows for good (fields can
      // never be deleted), so reusing the draft's ids would make every retry fail on the key.
      id: randomUUID(),
      document_id: documentId,
      party_id: partyId,
      type: field.type,
      label: field.type === 'text' ? (field.label ?? null) : null,
      required: field.required,
      page: field.page,
      x: field.x,
      y: field.y,
      width: field.width,
      height: field.height,
      value,
      filled_at: value !== null ? sentAtIso : null,
    })
  }
  const { data: insertedFields, error: fieldsError } = await admin.from('signing_fields').insert(fieldRows).select('id')
  if (fieldsError || !insertedFields || insertedFields.length !== fieldRows.length) {
    const detail = fieldsError ?? { message: 'row count mismatch' }
    reportWriteError(detail, { table: 'signing_fields', what: 'Placing the fields of an uploaded document', ids: { documentId } })
    return abort('placing the fields', new Error(detail.message))
  }

  try {
    await insertEvent(admin, {
      documentId,
      event: 'created',
      actorUserId: user.userId,
      meta: {
        version,
        source_sha256: sourceSha,
        kind: UPLOADED_DOCUMENT_KIND,
        original_sha256: originalSha,
        uploaded_sha256: raw.sha256,
        draft_id: draftId,
        page_count: draft.pageCount,
        owner_signoff: {
          signed_at: owner.signedAt,
          ip: owner.ip,
          user_agent: owner.userAgent,
          city: owner.city,
          region: owner.region,
          country: owner.country,
        },
      },
    })
  } catch (error) {
    return abort('recording the created event', error)
  }

  // ----- 6. The owner signs ------------------------------------------------------------------
  const { data: signed, error: signError } = await admin.rpc('signing_record_upload_signature', {
    p_party_id: ownerPartyId,
    p_typed_name: owner.typedName,
    p_agreed_text: owner.agreedText,
    p_method: 'sender',
    p_signature_style: ownerImagePath ? 'image' : null,
    p_signature_image_path: ownerImagePath,
    p_signature_image_sha256: ownerImagePath ? signatureImageSha : null,
    p_job_title: null,
    p_company_name: null,
    p_signing_for_company: false,
    p_authority_confirmed: false,
    p_ip: owner.ip,
    p_user_agent: owner.userAgent,
    p_city: owner.city,
    p_region: owner.region,
    p_country: owner.country,
    p_auth_user_id: user.userId,
  })
  const signResult = (signed ?? null) as { ok?: boolean; reason?: string; completed?: boolean } | null
  if (signError || !signResult?.ok) {
    const reason = signError ? signError.message : String(signResult?.reason ?? 'no answer')
    if (signError) reportWriteError(signError, { table: 'signing_parties', what: 'Recording the owner signature', ids: { documentId } })
    return abort('recording the owner signature', new Error(reason))
  }
  if (signResult.completed === true) {
    // Cannot happen with a signer still pending. If it does, the document is closed and cannot be
    // voided: say so loudly rather than carry on.
    await alertSigningFault('an uploaded document completed on the owner signature alone', new Error('completed at send'), { draftId, documentId })
    return failWith('Something went wrong and the document closed before it was sent. Tell support before you try again.')
  }

  // ----- 7. The stamped date must be the stored date -----------------------------------------
  const { data: dateFields, error: dateError } = await admin
    .from('signing_fields')
    .select('id, value')
    .eq('party_id', ownerPartyId)
    .eq('type', 'date_signed')
  if (dateError) {
    reportWriteError(dateError, { table: 'signing_fields', what: 'Reading the owner date back', ids: { documentId } })
    return abort('reading the signed date back', new Error(dateError.message))
  }
  const stored = (dateFields ?? []) as Array<{ id: string; value: string | null }>
  if (stored.some((field) => field.value !== stampedDate)) {
    return abort(
      'checking the signed date',
      new Error(`stamped ${stampedDate}, stored ${stored.map((field) => field.value).join(', ')}`),
      'The date changed while the document was being sent (it passed midnight). Nothing was sent. Press Send again.'
    )
  }

  // ----- 8. Link the draft: the commit point -------------------------------------------------
  const { data: linked, error: linkError } = await admin
    .from('signing_upload_drafts')
    .update({ sent_document_id: documentId })
    .eq('id', draftId)
    .eq('updated_at', draft.updatedAt)
    .is('sent_document_id', null)
    .select('id')
  if (linkError) {
    reportWriteError(linkError, { table: 'signing_upload_drafts', what: 'Linking the draft to its sent document', ids: { draftId, documentId } })
    return abort('linking the draft', new Error(linkError.message))
  }
  if (!linked || linked.length === 0) {
    // Another send of this draft finished first, or the draft changed after it was read.
    const again = await getDraft(draftId)
    const code: UploadErrorCode = again.ok && again.data.sentDocumentId !== null ? 'sent' : 'stale'
    return abort('linking the draft', new Error('the draft was no longer open'), UPLOAD_ERROR_MESSAGES[code], code)
  }

  // ----- 9. Void earlier unsigned versions (after the commit) --------------------------------
  const { data: replaced, error: replaceError } = await admin
    .from(TABLE_DOCUMENTS)
    .update({
      status: 'voided',
      voided_at: new Date().toISOString(),
      voided_by: user.userId,
      void_reason: `Replaced by version ${version}`,
    })
    .eq('subject_type', SIGNING_UPLOAD_SUBJECT)
    .eq('subject_id', draft.seriesId)
    .eq('series_key', UPLOADED_SERIES_KEY)
    .in('status', [...SIGNING_OPEN_STATUSES])
    .lt('version', version)
    .select('id')
  if (replaceError) {
    reportWriteError(replaceError, {
      table: TABLE_DOCUMENTS,
      what: 'Voiding earlier unsigned versions in the series',
      ids: { documentId, version },
      note: 'earlier versions may still be open alongside this one',
    })
    await alertSigningFault('could not void earlier versions after a send', new Error(replaceError.message), { documentId, version })
  }
  for (const row of replaced ?? []) {
    try {
      await insertEvent(admin, {
        documentId: row.id as string,
        event: 'voided',
        actorUserId: user.userId,
        meta: { reason: `Replaced by version ${version}`, replaced_by: documentId },
      })
    } catch (error) {
      await alertSigningFault('could not record the replacement of an earlier version', error, { documentId: row.id as string })
    }
  }

  // ----- 10. Email each signer ---------------------------------------------------------------
  const deliveries: PartyDelivery[] = []
  for (const row of insertedParties as SigningPartyRow[]) {
    const signer = [...signerParties.values()].find((candidate) => candidate.id === row.id)
    if (!signer || !row.email) continue
    let sent: Awaited<ReturnType<typeof sendSigningLinkEmail>>
    try {
      sent = await sendSigningLinkEmail({ document, party: row, rawToken: signer.rawToken, expiresAt, isReminder: false })
    } catch (error) {
      sent = { success: false, error: error instanceof Error ? error.message : 'Email failed', uncertain: false }
    }
    deliveries.push({
      partyId: row.id,
      name: row.name,
      email: row.email,
      email_status: sent.success ? 'sent' : 'failed',
      error: sent.success ? undefined : sent.error,
      code: sent.success ? undefined : sent.code,
      uncertain: sent.success ? undefined : sent.uncertain === true,
    })
    if (!sent.success) {
      await alertSigningFault('could not email a signer their link', new Error(sent.error ?? 'Email failed'), { documentId, partyId: row.id })
      continue
    }
    try {
      await insertEvent(admin, { documentId, partyId: row.id, event: 'sent', actorUserId: user.userId, meta: { to: row.email } })
    } catch (error) {
      await alertSigningFault('could not record that a signer link was sent', error, { documentId, partyId: row.id })
    }
  }

  return { ok: true, data: { documentId, deliveries } }
}
