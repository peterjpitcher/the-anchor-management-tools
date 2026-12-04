import { isAcceptableTypedName } from '@/lib/signing/agreement-text'
import { alertSigningFault } from '@/lib/signing/internal'
import { finaliseSigningDocument, type SigningPartyContext } from '@/lib/signing/service'
import { sha256Hex } from '@/lib/signing/tokens'
import type { SigningEvidence, SigningMethod } from '@/lib/signing/types'
import { createAdminClient } from '@/lib/supabase/admin'
import { normaliseSignatureImage, SignatureImageError } from './images'
import { MAX_FIELDS, MAX_SIGNATURE_IMAGE_BYTES } from './limits'
import { validateFieldValue, writeFieldValue } from './signer-fields'
import { readObject, recordedSignatureImagePath, signatureImagePath, writeObject } from './storage'
import { UPLOADED_DOCUMENT_KIND, type SignatureStyle, type UploadFieldType } from './types'
import { uploadedSignerAgreementText } from './wording'

/**
 * A signer's side of an uploaded document: staging a signature image, then completing. Server
 * only. Everything that identifies who is signing, which document and which boxes comes from the
 * resolved link. The request supplies only what the person typed, ticked and chose.
 */

const MAX_JOB_TITLE_LENGTH = 120
const MAX_COMPANY_NAME_LENGTH = 200

// ---------------------------------------------------------------------------
// Signature image
// ---------------------------------------------------------------------------

/** Room for a 2 MB image as base64 in JSON, or in a multipart envelope. */
const MAX_IMAGE_REQUEST_BYTES = Math.ceil((MAX_SIGNATURE_IMAGE_BYTES * 4) / 3) + 64 * 1024

export type ImageUploadReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: 'image_invalid' | 'image_too_large' }

/** Reads at most `cap` bytes of the body. Null when the body is larger, without reading the rest. */
async function readCapped(request: Request, cap: number): Promise<Buffer | null> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > cap) return null
  if (!request.body) return Buffer.alloc(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > cap) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

const DATA_URL = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/

/**
 * Pulls the image bytes out of the request: multipart field `file`, or JSON `{ dataUrl }`. The
 * body is capped while it is read, so an oversized upload is refused without being held in memory.
 * What the bytes really are is decided later by normaliseSignatureImage, not by anything the
 * browser said.
 */
export async function readSignatureImageUpload(request: Request): Promise<ImageUploadReadResult> {
  const body = await readCapped(request, MAX_IMAGE_REQUEST_BYTES)
  if (body === null) return { ok: false, reason: 'image_too_large' }
  const contentType = request.headers.get('content-type') ?? ''

  if (contentType.toLowerCase().startsWith('multipart/form-data')) {
    let file: FormDataEntryValue | null
    try {
      file = (await new Response(new Uint8Array(body), { headers: { 'content-type': contentType } }).formData()).get('file')
    } catch {
      return { ok: false, reason: 'image_invalid' }
    }
    if (!file || typeof file === 'string') return { ok: false, reason: 'image_invalid' }
    if (file.size > MAX_SIGNATURE_IMAGE_BYTES) return { ok: false, reason: 'image_too_large' }
    return { ok: true, bytes: Buffer.from(await file.arrayBuffer()) }
  }

  if (contentType.toLowerCase().startsWith('application/json')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(body.toString('utf8'))
    } catch {
      return { ok: false, reason: 'image_invalid' }
    }
    const dataUrl = typeof parsed === 'object' && parsed !== null ? (parsed as { dataUrl?: unknown }).dataUrl : null
    const match = typeof dataUrl === 'string' ? DATA_URL.exec(dataUrl) : null
    if (!match) return { ok: false, reason: 'image_invalid' }
    const bytes = Buffer.from(match[1], 'base64')
    if (bytes.length > MAX_SIGNATURE_IMAGE_BYTES) return { ok: false, reason: 'image_too_large' }
    return { ok: true, bytes }
  }

  return { ok: false, reason: 'image_invalid' }
}

export type StageImageResult =
  | { ok: true; sha256: string }
  | { ok: false; reason: 'image_invalid' | 'image_too_large' | 'wrong_kind' }

/**
 * Re-encodes the image and stores it at the party's own staging path, replacing an earlier one
 * while the person is still pending. The staging path is scratch space: completion copies what it
 * fingerprints to a path that can never change, and records that one. The route has already checked the link is open. A failed
 * storage write is thrown: the signer is told it did not save, and we are alerted.
 */
export async function stageSignerSignatureImage(
  context: SigningPartyContext,
  bytes: Buffer
): Promise<StageImageResult> {
  const { document, party } = context
  if (document.kind !== UPLOADED_DOCUMENT_KIND) return { ok: false, reason: 'wrong_kind' }
  let normalised: { png: Buffer; sha256: string }
  try {
    normalised = await normaliseSignatureImage(bytes)
  } catch (error) {
    if (error instanceof SignatureImageError) return { ok: false, reason: error.code }
    throw error
  }
  const path = signatureImagePath(document.subject_id, document.id, party.id)
  const written = await writeObject(path, normalised.png, { contentType: 'image/png', upsert: true })
  if (!written.ok) throw new Error('Could not store the signature image')
  return { ok: true, sha256: normalised.sha256 }
}

// ---------------------------------------------------------------------------
// Completing
// ---------------------------------------------------------------------------

export interface CompleteUploadedSigningBody {
  typedName: string
  agreedText: string
  /** Null when the person has no signature box. */
  signature: { style: SignatureStyle } | null
  /** Final values keyed by field id. Only this person's text and tick boxes are accepted. */
  values: Record<string, string>
  jobTitle: string | null
  companyName: string | null
  authorityConfirmed: boolean
}

export type CompleteUploadedSigningResult =
  | { ok: true; completed: boolean; documentId: string }
  | { ok: false; reason: string; fieldIds?: string[] }

interface FreshParty {
  hashed_token: string | null
  status: string
  document_viewed_at: string | null
  signing_for_company: boolean
  witnessed_by: string | null
}

interface OwnField {
  id: string
  type: UploadFieldType
  value: string | null
}

function cleanOptional(value: string | null | undefined, max: number): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed.slice(0, max)
}

/** The ids of the submitted boxes whose stored value is not the submitted one. */
async function findDrift(
  admin: ReturnType<typeof createAdminClient>,
  documentId: string,
  partyId: string,
  expected: Map<string, string | null>
): Promise<string[]> {
  if (expected.size === 0) return []
  const { data, error } = await admin
    .from('signing_fields')
    .select('id, value')
    .eq('document_id', documentId)
    .eq('party_id', partyId)
  if (error) throw new Error(`Could not read the fields back: ${error.message}`)
  const stored = new Map(((data ?? []) as Array<{ id: string; value: string | null }>).map((row) => [row.id, row.value ?? null]))
  return [...expected.entries()].filter(([id, value]) => (stored.get(id) ?? null) !== value).map(([id]) => id)
}

export async function completeUploadedSigning(input: {
  context: SigningPartyContext
  body: CompleteUploadedSigningBody
  evidence: SigningEvidence
}): Promise<CompleteUploadedSigningResult> {
  const { context, body, evidence } = input
  const { document, party } = context
  if (document.kind !== UPLOADED_DOCUMENT_KIND) return { ok: false, reason: 'wrong_kind' }

  if (!isAcceptableTypedName(body.typedName)) return { ok: false, reason: 'name_not_acceptable' }
  const expectedText = uploadedSignerAgreementText(document.title)
  if (body.agreedText !== expectedText) return { ok: false, reason: 'agreement_text_changed' }
  if (Object.keys(body.values).length > MAX_FIELDS) return { ok: false, reason: 'value_invalid' }

  const admin = createAdminClient()

  // The person as they stand now, not as they stood when the page was opened.
  const { data: freshRow, error: freshError } = await admin
    .from('signing_parties')
    .select('hashed_token, status, document_viewed_at, signing_for_company, witnessed_by')
    .eq('id', party.id)
    .eq('document_id', document.id)
    .maybeSingle()
  if (freshError) throw new Error(`Could not check the signing link: ${freshError.message}`)
  if (!freshRow) throw new Error('The signer vanished while signing')
  const fresh = freshRow as FreshParty
  // A newer link (a reminder, a resend) kills this one, for a signature too.
  if ((fresh.hashed_token ?? null) !== (party.hashed_token ?? null)) return { ok: false, reason: 'link_replaced' }
  if (fresh.status === 'signed') return { ok: false, reason: 'already_signed' }
  if (fresh.status === 'declined') return { ok: false, reason: 'already_declined' }
  if (!fresh.document_viewed_at) return { ok: false, reason: 'document_not_viewed' }

  // Their own boxes, read by the link's party and document. A value for any id outside this
  // list is refused whole: nothing is written.
  const { data: ownRows, error: ownError } = await admin
    .from('signing_fields')
    .select('id, type, value')
    .eq('document_id', document.id)
    .eq('party_id', party.id)
  if (ownError) throw new Error(`Could not read the fields: ${ownError.message}`)
  const own = new Map(((ownRows ?? []) as OwnField[]).map((field) => [field.id, field]))

  const writes: Array<{ id: string; value: string | null }> = []
  const expected = new Map<string, string | null>()
  for (const [fieldId, raw] of Object.entries(body.values)) {
    const field = own.get(fieldId)
    if (!field) return { ok: false, reason: 'field_not_found' }
    const checked = validateFieldValue(field.type, raw)
    if (!checked.ok) return { ok: false, reason: checked.reason }
    expected.set(fieldId, checked.value)
    if (checked.value !== field.value) writes.push({ id: fieldId, value: checked.value })
  }

  // The staged image is read and fingerprinted here, never trusted from the request. What is
  // recorded is a copy of exactly those bytes at a path named after their fingerprint, written
  // once and never replaced: the staging path can still be overwritten by another tab, and a
  // recorded image that changed afterwards would stop the finished copy from ever being built.
  let imagePath: string | null = null
  let imageSha256: string | null = null
  const style = body.signature?.style ?? null
  if (style === 'image' || style === 'drawn') {
    const stored = await readObject(signatureImagePath(document.subject_id, document.id, party.id))
    if (!stored.ok) {
      if (stored.reason === 'missing') return { ok: false, reason: 'signature_image_missing' }
      throw new Error('Could not read the staged signature image')
    }
    const sha256 = sha256Hex(stored.bytes)
    const recorded = recordedSignatureImagePath(document.subject_id, document.id, party.id, sha256)
    // The same bytes already there (a second attempt) are the same file: that is success.
    const written = await writeObject(recorded, stored.bytes, { contentType: 'image/png', upsert: false })
    if (!written.ok && !written.alreadyExists) throw new Error('Could not keep the signature image')
    imagePath = recorded
    imageSha256 = sha256
  }

  for (const write of writes) {
    const outcome = await writeFieldValue({ documentId: document.id, partyId: party.id, fieldId: write.id, value: write.value })
    if (!outcome.ok) return { ok: false, reason: outcome.reason === 'closed' ? 'document_not_open' : outcome.reason }
  }

  // An autosave that was already on its way when Sign was pressed may have landed since. The
  // signing function signs what is stored, so put right anything that drifted, as late as we can.
  const drifted = await findDrift(admin, document.id, party.id, expected)
  for (const fieldId of drifted) {
    const outcome = await writeFieldValue({ documentId: document.id, partyId: party.id, fieldId, value: expected.get(fieldId) ?? null })
    if (!outcome.ok) return { ok: false, reason: outcome.reason === 'closed' ? 'document_not_open' : outcome.reason }
  }

  // A private individual is never asked for a job title, company or authority, so anything sent
  // for them is dropped. Whether someone signs for a company is the owner's decision, from the row.
  const forCompany = fresh.signing_for_company
  const method: SigningMethod = fresh.witnessed_by ? 'in_person' : 'link'
  const { data, error } = await admin.rpc('signing_record_upload_signature', {
    p_party_id: party.id,
    p_typed_name: body.typedName,
    p_agreed_text: expectedText,
    p_method: method,
    p_signature_style: style,
    p_signature_image_path: imagePath,
    p_signature_image_sha256: imageSha256,
    p_job_title: forCompany ? cleanOptional(body.jobTitle, MAX_JOB_TITLE_LENGTH) : null,
    p_company_name: forCompany ? cleanOptional(body.companyName, MAX_COMPANY_NAME_LENGTH) : null,
    p_signing_for_company: forCompany,
    p_authority_confirmed: forCompany && body.authorityConfirmed === true,
    p_ip: evidence.ip,
    p_user_agent: evidence.userAgent,
    p_city: evidence.city,
    p_region: evidence.region,
    p_country: evidence.country,
    p_auth_user_id: null,
    p_witnessed_by: method === 'in_person' ? fresh.witnessed_by : null,
  })
  if (error) throw new Error(`Could not record the signature: ${error.message}`)
  // Anything that is not a clear answer from the database is a failure, never a success.
  if (typeof data !== 'object' || data === null || typeof (data as { ok?: unknown }).ok !== 'boolean') {
    throw new Error('The signing function gave no usable answer')
  }
  const result = data as { ok: boolean; reason?: string; completed?: boolean; field_ids?: unknown }
  if (!result.ok) {
    const fieldIds = Array.isArray(result.field_ids) ? result.field_ids.filter((id): id is string => typeof id === 'string') : undefined
    return { ok: false, reason: result.reason ?? 'refused', ...(fieldIds ? { fieldIds } : {}) }
  }

  // The values are closed now. If what is stored is not what the person submitted (an older save
  // landed in the last instant before the signature), it cannot be corrected: say so loudly.
  try {
    const late = await findDrift(admin, document.id, party.id, expected)
    if (late.length > 0) {
      await alertSigningFault(
        'a signed value differs from what the signer submitted',
        new Error('an autosave landed between the final write and the signature'),
        { documentId: document.id, partyId: party.id, fieldIds: late }
      )
    }
  } catch (checkError) {
    await alertSigningFault('could not check the signed values', checkError, { documentId: document.id, partyId: party.id })
  }

  if (result.completed) {
    // The signature stands whatever happens next. Finishing off (the finished PDF, the record
    // page, the copies) is retried from the download path and the daily cron.
    try {
      await finaliseSigningDocument(document.id)
    } catch (finaliseError) {
      await alertSigningFault('signed but not finalised', finaliseError, { documentId: document.id })
    }
  }
  return { ok: true, completed: Boolean(result.completed), documentId: document.id }
}
