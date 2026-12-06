import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { reportWriteError, type SupabaseWriteError } from '@/lib/supabase/settle-write'
import type { SigningBrand, SigningDocumentStatus, SigningPartyStatus } from '@/lib/signing/types'
import { checkDraftFields } from './fields'
import { roundFraction } from './geometry'
import { inspectPdf } from './pdf-inspect'
import {
  MAX_FIELDS,
  MAX_MESSAGE_LENGTH,
  MAX_PDF_BYTES,
  MAX_PDF_PAGES,
  MAX_RECIPIENTS,
  MAX_TEXT_VALUE_LENGTH,
} from './limits'
import { uploadedDocumentStatus } from './status'
import {
  createUploadToken,
  isPathOwnedByDraft,
  isUuid,
  originalPdfPath,
  readObject,
  statObject,
  removeDraftUploadFiles,
  removeObjects,
  sha256Hex,
  uploadFolderOf,
  uploadedPdfPath,
  writeObject,
} from './storage'
import {
  OWNER_RECIPIENT_KEY,
  UPLOAD_FIELD_TYPES,
  UPLOAD_SIGNER_ROLES,
  UPLOADED_DOCUMENT_KIND,
  type DraftField,
  type DraftOwnerSignature,
  type DraftRecipient,
  type PageGeometry,
  type UploadDraft,
  type UploadErrorCode,
  type UploadListFilter,
  type UploadListRow,
} from './types'

/**
 * Drafts of uploaded documents: the editable working copy before Send (plan C.2). Server only.
 *
 * Every function here assumes the caller has already passed requireSigningUploadsAdmin(); the
 * actions do that first. All writes go through the admin client (the tables are closed to every
 * other role), read their own result, and return a failure rather than pretending. Rows are
 * mapped from snake_case by hand.
 *
 * Concurrency: every change that follows a read carries the `updated_at` the caller saw
 * (`expectedUpdatedAt`), and the update only matches that exact value, so two tabs cannot
 * overwrite each other. A draft that has been sent matches nothing (`sent_document_id` is null in
 * every update's filter, and the database trigger refuses it as well).
 */

const TABLE = 'signing_upload_drafts'

/** The column list every read of a draft row uses (also read by owner-signoff.ts). */
export const DRAFT_COLUMNS =
  'id, series_id, title, brand, message, vendor_id, original_pdf_path, original_sha256, page_count, pages, recipients, fields, owner_signed_at, owner_signature, sent_document_id, created_by, created_at, updated_at'

/** The rows a list screen shows at most. */
const LIST_LIMIT = 100

export type DraftOutcome<T> = { ok: true; data: T } | { ok: false; code?: UploadErrorCode; message: string }

/** Plain wording for each code, shown to the owner as it is. */
export const UPLOAD_ERROR_MESSAGES: Record<UploadErrorCode, string> = {
  not_pdf: 'That file is not a PDF. Choose a PDF file.',
  too_large: 'That file is too large. The most we can take is 20 MB.',
  too_many_pages: `That PDF has too many pages. The most we can take is ${MAX_PDF_PAGES}.`,
  password_protected: 'That PDF is password protected. Remove the password and upload it again.',
  unreadable: 'That PDF could not be read. Try saving it again from the program that made it.',
  stale: 'Someone changed this draft. Reload the page and try again.',
  sent: 'This document has already been sent, so it can no longer be changed.',
  no_file: 'The file did not arrive. Upload it again.',
  not_signed_off: 'Sign your part before sending.',
  signoff_stale: 'The document changed after you signed. Sign it again.',
  missing_signature_field: 'Every signer needs a signature field.',
  invalid_fields: 'Those fields cannot be saved.',
  invalid_recipients: 'Those people cannot be saved.',
  no_saved_signature: 'Save a signature image first.',
  image_invalid: 'That image could not be read. Use a PNG or JPEG.',
  image_too_large: 'That image is too large. Use one under 2 MB.',
  forbidden: 'You do not have permission to do that.',
  not_found: 'That draft could not be found.',
}

const GENERIC_FAILURE = 'Something went wrong on our side and nothing was saved. Please try again.'

function fail<T = never>(message: string, code?: UploadErrorCode): DraftOutcome<T> {
  return code ? { ok: false, code, message } : { ok: false, message }
}

function failCode<T = never>(code: UploadErrorCode): DraftOutcome<T> {
  return { ok: false, code, message: UPLOAD_ERROR_MESSAGES[code] }
}

function reportRead(error: SupabaseWriteError, what: string, ids?: Record<string, string | null>): void {
  reportWriteError(error, { table: TABLE, what, ids })
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

interface DraftRow {
  id: string
  series_id: string
  title: string
  brand: string
  message: string | null
  vendor_id: string | null
  original_pdf_path: string | null
  original_sha256: string | null
  page_count: number | null
  pages: unknown
  recipients: unknown
  fields: unknown
  owner_signed_at: string | null
  owner_signature: unknown
  sent_document_id: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

const finite = z.number().finite()
const nullableString = z.string().nullable()

const storedPageSchema = z.object({
  page: z.number().int().min(1),
  cropBox: z.object({ x: finite, y: finite, width: finite, height: finite }),
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  width: finite,
  height: finite,
})

const storedRecipientSchema = z.object({
  key: z.string().min(1),
  name: z.string(),
  email: z.string(),
  role: z.enum(UPLOAD_SIGNER_ROLES),
  signingForCompany: z.boolean(),
  companyName: nullableString,
  order: z.number().int(),
  contactId: nullableString.optional(),
})

const storedFieldSchema = z.object({
  id: z.string().min(1),
  recipientKey: z.string().min(1),
  type: z.enum(UPLOAD_FIELD_TYPES),
  label: nullableString,
  required: z.boolean(),
  page: z.number().int(),
  x: finite,
  y: finite,
  width: finite,
  height: finite,
  value: nullableString,
})

const storedOwnerSignatureSchema = z.object({
  signedAt: z.string(),
  typedName: z.string(),
  agreedText: z.string(),
  ip: nullableString,
  userAgent: nullableString,
  city: nullableString,
  region: nullableString,
  country: nullableString,
  signatureImageSha256: nullableString,
  originalSha256: z.string(),
  fieldsSha256: z.string(),
})

/** A row that does not read back cleanly is a fault to report, never data to guess at. */
export function mapDraftRow(row: DraftRow): UploadDraft | null {
  const pages = z.array(storedPageSchema).safeParse(row.pages)
  const recipients = z.array(storedRecipientSchema).safeParse(row.recipients)
  const fields = z.array(storedFieldSchema).safeParse(row.fields)
  if (!pages.success || !recipients.success || !fields.success || (row.brand !== 'staff' && row.brand !== 'guest')) {
    console.error('[signing-uploads] A draft row could not be read back', { draftId: row.id })
    return null
  }
  let ownerSignature: DraftOwnerSignature | null = null
  if (row.owner_signature !== null && row.owner_signature !== undefined) {
    const parsed = storedOwnerSignatureSchema.safeParse(row.owner_signature)
    if (!parsed.success) {
      console.error('[signing-uploads] A draft sign-off could not be read back', { draftId: row.id })
      return null
    }
    ownerSignature = parsed.data
  }
  return {
    id: row.id,
    seriesId: row.series_id,
    title: row.title,
    brand: row.brand as SigningBrand,
    message: row.message,
    vendorId: row.vendor_id,
    originalPdfPath: row.original_pdf_path,
    originalSha256: row.original_sha256,
    pageCount: row.page_count,
    pages: pages.data as PageGeometry[],
    recipients: recipients.data.map((recipient) => ({ ...recipient, contactId: recipient.contactId ?? null })) as DraftRecipient[],
    fields: fields.data,
    ownerSignedAt: row.owner_signed_at,
    ownerSignature,
    sentDocumentId: row.sent_document_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type ReadRow = { ok: true; row: DraftRow | null } | { ok: false }

async function readRow(draftId: string): Promise<ReadRow> {
  const { data, error } = await createAdminClient().from('signing_upload_drafts').select(DRAFT_COLUMNS).eq('id', draftId).maybeSingle()
  if (error) {
    reportRead(error, 'Reading a draft', { draftId })
    return { ok: false }
  }
  return { ok: true, row: (data as DraftRow | null) ?? null }
}

export async function getDraft(draftId: string): Promise<DraftOutcome<UploadDraft>> {
  if (!isUuid(draftId)) return failCode('not_found')
  const read = await readRow(draftId)
  if (!read.ok) return fail(GENERIC_FAILURE)
  if (!read.row) return failCode('not_found')
  const draft = mapDraftRow(read.row)
  return draft ? { ok: true, data: draft } : fail(GENERIC_FAILURE)
}

/**
 * The newest version in a series: the draft the series page opens. A document's subject is its
 * series, so a record of version 2 must land on version 2, not on the first draft.
 */
export async function getNewestDraftIdInSeries(seriesId: string): Promise<DraftOutcome<{ draftId: string }>> {
  if (!isUuid(seriesId)) return failCode('not_found')
  const { data, error } = await createAdminClient()
    .from('signing_upload_drafts')
    .select('id')
    .eq('series_id', seriesId)
    .order('created_at', { ascending: false })
    .limit(1)
  if (error) {
    reportRead(error, 'Finding the newest draft in a series', { seriesId })
    return fail(GENERIC_FAILURE)
  }
  const row = ((data ?? []) as Array<{ id: string }>)[0]
  return row ? { ok: true, data: { draftId: row.id } } : failCode('not_found')
}

/** Why an update that matched nothing matched nothing: gone, sent, or changed by someone else. */
async function explainNoMatch(draftId: string): Promise<DraftOutcome<never>> {
  const read = await readRow(draftId)
  if (!read.ok) return fail(GENERIC_FAILURE)
  if (!read.row) return failCode('not_found')
  if (read.row.sent_document_id) return failCode('sent')
  return failCode('stale')
}

const expectedSchema = z.string().datetime({ offset: true })

/** The one way a draft is changed after it exists. */
async function applyUpdate(
  draftId: string,
  expectedUpdatedAt: string,
  patch: Record<string, unknown>,
  what: string
): Promise<DraftOutcome<UploadDraft>> {
  if (!isUuid(draftId)) return failCode('not_found')
  if (!expectedSchema.safeParse(expectedUpdatedAt).success) return failCode('stale')
  const { data, error } = await createAdminClient()
    .from('signing_upload_drafts')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', draftId)
    .eq('updated_at', expectedUpdatedAt)
    .is('sent_document_id', null)
    .select(DRAFT_COLUMNS)
    .maybeSingle()
  if (error) {
    reportWriteError(error, { table: TABLE, what, ids: { draftId } })
    // A foreign key refusal is the one failure the owner can act on: the client no longer exists.
    if (error.code === '23503') return fail('That client could not be found.')
    return fail(GENERIC_FAILURE)
  }
  if (!data) return explainNoMatch(draftId)
  const draft = mapDraftRow(data as DraftRow)
  return draft ? { ok: true, data: draft } : fail(GENERIC_FAILURE)
}

// ---------------------------------------------------------------------------
// Create, details, people, fields, delete
// ---------------------------------------------------------------------------

const titleSchema = z.string().trim().min(1, 'Give the document a title.').max(200, 'That title is too long.')
const brandSchema = z.enum(['staff', 'guest'])

export async function createDraft(input: {
  title: string
  brand: SigningBrand
  seriesId?: string
  createdBy: string | null
}): Promise<DraftOutcome<UploadDraft>> {
  const parsed = z
    .object({ title: titleSchema, brand: brandSchema, seriesId: z.string().uuid().optional() })
    .safeParse({ title: input.title, brand: input.brand, seriesId: input.seriesId })
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? 'Those details cannot be saved.')

  const admin = createAdminClient()
  const id = randomUUID()

  if (parsed.data.seriesId) {
    // A new version joins a series that exists. Anything else would invent a series.
    const { data: existing, error: seriesError } = await admin
      .from('signing_upload_drafts')
      .select('id')
      .eq('series_id', parsed.data.seriesId)
      .limit(1)
    if (seriesError) {
      reportRead(seriesError, 'Checking a series', { seriesId: parsed.data.seriesId })
      return fail(GENERIC_FAILURE)
    }
    if (!existing || existing.length === 0) return fail('That document series could not be found.')
  }

  const { data, error } = await admin
    .from('signing_upload_drafts')
    .insert({
      id,
      series_id: parsed.data.seriesId ?? id,
      title: parsed.data.title,
      brand: parsed.data.brand,
      created_by: input.createdBy,
    })
    .select(DRAFT_COLUMNS)
    .single()
  if (error || !data) {
    reportWriteError(error ?? { message: 'No row came back' }, { table: TABLE, what: 'Creating a draft', ids: { draftId: id } })
    return fail(GENERIC_FAILURE)
  }
  const draft = mapDraftRow(data as DraftRow)
  return draft ? { ok: true, data: draft } : fail(GENERIC_FAILURE)
}

export interface DetailsPatch {
  title?: string
  brand?: SigningBrand
  message?: string | null
  vendorId?: string | null
}

export async function updateDetails(draftId: string, expectedUpdatedAt: string, input: DetailsPatch): Promise<DraftOutcome<UploadDraft>> {
  const parsed = z
    .object({
      title: titleSchema.optional(),
      brand: brandSchema.optional(),
      message: z
        .string()
        .trim()
        .max(MAX_MESSAGE_LENGTH, `The message can be at most ${MAX_MESSAGE_LENGTH} characters.`)
        .nullable()
        .optional(),
      vendorId: z.string().uuid().nullable().optional(),
    })
    .safeParse(input)
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? 'Those details cannot be saved.')

  const patch: Record<string, unknown> = {}
  if (parsed.data.title !== undefined) patch.title = parsed.data.title
  if (parsed.data.brand !== undefined) patch.brand = parsed.data.brand
  if (parsed.data.message !== undefined) patch.message = parsed.data.message && parsed.data.message.length > 0 ? parsed.data.message : null
  if (parsed.data.vendorId !== undefined) patch.vendor_id = parsed.data.vendorId

  if (Object.keys(patch).length === 0) {
    // Nothing to change: still say whether the caller's copy is current.
    const current = await getDraft(draftId)
    if (!current.ok) return current
    return current.data.updatedAt === expectedUpdatedAt ? current : failCode('stale')
  }
  return applyUpdate(draftId, expectedUpdatedAt, patch, 'Updating draft details')
}

const recipientSchema = z.object({
  key: z.string().uuid('Each person needs an id.'),
  name: z.string().trim().min(1, 'Every signer needs a name.').max(200, 'A name is too long.'),
  email: z.string().trim().min(1, 'Every signer needs an email address.').max(254).email('One of the email addresses is not valid.'),
  role: z.enum(UPLOAD_SIGNER_ROLES),
  signingForCompany: z.boolean(),
  companyName: z.string().trim().max(200, 'A company name is too long.').nullable(),
  order: z.number().int(),
  contactId: z.string().uuid().nullable().optional(),
})

export async function saveRecipients(draftId: string, expectedUpdatedAt: string, recipients: DraftRecipient[]): Promise<DraftOutcome<UploadDraft>> {
  const parsed = z
    .array(recipientSchema)
    .max(MAX_RECIPIENTS, `A document can have at most ${MAX_RECIPIENTS} signers.`)
    .safeParse(recipients)
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? UPLOAD_ERROR_MESSAGES.invalid_recipients, 'invalid_recipients')

  const keys = new Set<string>()
  for (const recipient of parsed.data) {
    if (keys.has(recipient.key)) return fail('Two signers share the same id.', 'invalid_recipients')
    keys.add(recipient.key)
    if (recipient.signingForCompany && !recipient.companyName) {
      return fail(`Enter the company ${recipient.name} signs for.`, 'invalid_recipients')
    }
  }

  const current = await getDraft(draftId)
  if (!current.ok) return current
  if (current.data.sentDocumentId) return failCode('sent')

  // Position in the list is the order; a company name means nothing for a private individual.
  const cleaned: DraftRecipient[] = parsed.data.map((recipient, index) => ({
    key: recipient.key,
    name: recipient.name,
    email: recipient.email,
    role: recipient.role,
    signingForCompany: recipient.signingForCompany,
    companyName: recipient.signingForCompany ? recipient.companyName : null,
    order: index + 1,
    contactId: recipient.contactId ?? null,
  }))

  // A person taken off the list takes their fields with them, in the same write, so no field is
  // ever left pointing at nobody. The caller gets the draft back and shows what is left.
  const remaining = current.data.fields.filter((field) => field.recipientKey === OWNER_RECIPIENT_KEY || keys.has(field.recipientKey))
  const patch: Record<string, unknown> = { recipients: cleaned }
  if (remaining.length !== current.data.fields.length) patch.fields = remaining
  return applyUpdate(draftId, expectedUpdatedAt, patch, 'Saving the signers')
}

const fieldSchema = z.object({
  id: z.string().uuid('A field has no id.'),
  recipientKey: z.string().min(1).max(64),
  type: z.enum(UPLOAD_FIELD_TYPES),
  label: z.string().trim().max(100, 'A field label is too long.').nullable(),
  required: z.boolean(),
  page: z.number().int().min(1).max(MAX_PDF_PAGES),
  x: finite,
  y: finite,
  width: finite,
  height: finite,
  value: z.string().max(MAX_TEXT_VALUE_LENGTH, `A value can be at most ${MAX_TEXT_VALUE_LENGTH} characters.`).nullable(),
})

export async function saveFields(draftId: string, expectedUpdatedAt: string, fields: DraftField[]): Promise<DraftOutcome<UploadDraft>> {
  const parsed = z
    .array(fieldSchema)
    .max(MAX_FIELDS, `A document can have at most ${MAX_FIELDS} fields.`)
    .safeParse(fields)
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? UPLOAD_ERROR_MESSAGES.invalid_fields, 'invalid_fields')

  const current = await getDraft(draftId)
  if (!current.ok) return current
  if (current.data.sentDocumentId) return failCode('sent')

  const cleaned: DraftField[] = []
  for (const field of parsed.data) {
    if (field.value !== null) {
      // Only the owner's own text and tick fields carry a value before Send (step 4).
      if (field.recipientKey !== OWNER_RECIPIENT_KEY || (field.type !== 'text' && field.type !== 'checkbox')) {
        return fail('Only your own text and tick fields can hold a value.', 'invalid_fields')
      }
      if (field.type === 'checkbox' && field.value !== 'true' && field.value !== 'false') {
        return fail('A tick box can only be ticked or not.', 'invalid_fields')
      }
    }
    cleaned.push({
      id: field.id,
      recipientKey: field.recipientKey,
      type: field.type,
      label: field.type === 'text' && field.label ? field.label : null,
      // A signature is always required (spec 3.1).
      required: field.type === 'signature' ? true : field.required,
      page: field.page,
      // Six places, the precision the database keeps, so what is saved here is what Send will insert.
      x: roundFraction(field.x),
      y: roundFraction(field.y),
      width: roundFraction(field.width),
      height: roundFraction(field.height),
      value: field.value,
    })
  }

  // A draft is saved after every step, so "a signer has no signature field yet" is not a reason
  // to refuse a save: that is checked at Send. Everything about a field itself is.
  const problems = checkDraftFields({
    fields: cleaned,
    recipients: current.data.recipients,
    pageCount: current.data.pageCount ?? 0,
    ownerHasSavedSignature: true,
  }).filter((problem) => problem.blocking && !(problem.fieldId === null && problem.recipientKey !== null))
  if (problems.length > 0) return fail(problems[0].message, 'invalid_fields')

  return applyUpdate(draftId, expectedUpdatedAt, { fields: cleaned }, 'Saving the fields')
}

export async function deleteDraft(draftId: string): Promise<DraftOutcome<undefined>> {
  if (!isUuid(draftId)) return failCode('not_found')
  const { data, error } = await createAdminClient()
    .from('signing_upload_drafts')
    .delete()
    .eq('id', draftId)
    .is('sent_document_id', null)
    .select('id')
  if (error) {
    reportWriteError(error, { table: TABLE, what: 'Deleting a draft', ids: { draftId } })
    return fail(GENERIC_FAILURE)
  }
  if (!data || data.length === 0) {
    const why = await explainNoMatch(draftId)
    // "Stale" is meaningless for a delete: the draft is there and unsent, so the delete just did not land.
    return why.ok === false && why.code === 'stale' ? fail(GENERIC_FAILURE) : why
  }
  // The row is gone, which is what the owner asked for. A file that could not be removed is an
  // orphan, reported in the log, and does not undo the delete.
  await removeDraftUploadFiles(draftId)
  return { ok: true, data: undefined }
}

// ---------------------------------------------------------------------------
// File upload: request, then confirm
// ---------------------------------------------------------------------------

export async function requestFileUpload(input: {
  draftId: string
  fileName: string
  fileSize: number
}): Promise<DraftOutcome<{ uploadId: string; path: string; token: string }>> {
  if (!isUuid(input.draftId)) return failCode('not_found')
  const name = typeof input.fileName === 'string' ? input.fileName.trim() : ''
  if (name.length === 0 || name.length > 255 || !/\.pdf$/i.test(name)) return failCode('not_pdf')
  if (!Number.isInteger(input.fileSize) || input.fileSize <= 0) return failCode('no_file')
  if (input.fileSize > MAX_PDF_BYTES) return failCode('too_large')

  const current = await getDraft(input.draftId)
  if (!current.ok) return current
  if (current.data.sentDocumentId) return failCode('sent')

  const uploadId = randomUUID()
  const issued = await createUploadToken(uploadedPdfPath(input.draftId, uploadId))
  if (!issued.ok) return fail(GENERIC_FAILURE)
  return { ok: true, data: { uploadId, path: issued.path, token: issued.token } }
}

/**
 * Adopts a file the browser stored. The size, type and shape are judged here on the stored
 * object, never on what the browser claimed. On any refusal the files of this attempt are removed
 * and the draft is left on whatever file it had.
 */
export async function confirmFileUpload(input: { draftId: string; uploadId: string }): Promise<DraftOutcome<UploadDraft>> {
  if (!isUuid(input.draftId)) return failCode('not_found')
  // The upload id becomes part of a storage path: only a real uuid is accepted, so it cannot name a folder elsewhere.
  if (!isUuid(input.uploadId)) return failCode('no_file')

  const current = await getDraft(input.draftId)
  if (!current.ok) return current
  const draft = current.data
  if (draft.sentDocumentId) return failCode('sent')

  const rawPath = uploadedPdfPath(input.draftId, input.uploadId)
  const processedPath = originalPdfPath(input.draftId, input.uploadId)

  // A confirm that is retried after it already landed changes nothing.
  if (draft.originalPdfPath === processedPath) return { ok: true, data: draft }

  // Another confirm of this same upload may have won while this one ran. Before deleting, look at
  // the draft as it is now: if it points at this attempt's file, the files are the winner's too
  // and must stay. Returns the draft in that case, so the caller can report the same success.
  const adoptedElsewhere = async (): Promise<UploadDraft | null> => {
    const now = await getDraft(input.draftId)
    return now.ok && now.data.originalPdfPath === processedPath ? now.data : null
  }
  const discardAttempt = async (): Promise<void> => {
    if (await adoptedElsewhere()) return
    await removeObjects([rawPath, processedPath])
  }

  // Size from storage metadata first: an oversized file is refused without being read into memory.
  const measured = await statObject(rawPath)
  if (!measured.ok) {
    return measured.reason === 'missing' ? failCode('no_file') : fail(GENERIC_FAILURE)
  }
  if (measured.size !== null && measured.size > MAX_PDF_BYTES) {
    await discardAttempt()
    return failCode('too_large')
  }

  const stored = await readObject(rawPath)
  if (!stored.ok) {
    return stored.reason === 'missing' ? failCode('no_file') : fail(GENERIC_FAILURE)
  }
  // The content checks stay for files within the limit (and for a store that reports no size).
  if (stored.bytes.length > MAX_PDF_BYTES) {
    await discardAttempt()
    return failCode('too_large')
  }

  const inspected = await inspectPdf(stored.bytes)
  if (!inspected.ok) {
    await discardAttempt()
    return failCode(inspected.code)
  }

  const originalBytes = inspected.flattened ?? stored.bytes
  const written = await writeObject(processedPath, originalBytes, { contentType: 'application/pdf' })
  if (!written.ok && !written.alreadyExists) {
    await discardAttempt()
    return fail(GENERIC_FAILURE)
  }

  // Fields on a page the new file does not have cannot stay. Others keep their place; the sign-off
  // is cleared by the database either way because the file changed.
  const pageCount = inspected.pages.length
  const keptFields = draft.fields.filter((field) => field.page <= pageCount)
  const patch: Record<string, unknown> = {
    original_pdf_path: processedPath,
    original_sha256: sha256Hex(originalBytes),
    page_count: pageCount,
    pages: inspected.pages,
  }
  if (keptFields.length !== draft.fields.length) patch.fields = keptFields

  const updated = await applyUpdate(input.draftId, draft.updatedAt, patch, 'Attaching the uploaded file')
  if (!updated.ok) {
    // A lost race with a confirm of this same upload is a success: the file is attached.
    const winner = await adoptedElsewhere()
    if (winner) return { ok: true, data: winner }
    // The draft still points at its old file, so this attempt's files are nobody's.
    await discardAttempt()
    return updated
  }

  // The row now points at the new file: the previous attempt's files can go. Failure leaves an
  // orphan and is reported, and does not undo the upload.
  const previous = draft.originalPdfPath
  if (previous && isPathOwnedByDraft(previous, input.draftId)) {
    const folder = uploadFolderOf(previous, input.draftId)
    if (folder && folder !== processedPath.slice(0, processedPath.lastIndexOf('/'))) {
      await removeObjects([`${folder}/uploaded.pdf`, `${folder}/original.pdf`])
    }
  }
  return updated
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

const STATUSES_BY_FILTER: Record<Exclude<UploadListFilter, 'drafts'>, SigningDocumentStatus[]> = {
  out: ['sent', 'part_signed'],
  completed: ['completed'],
  closed: ['declined', 'voided', 'expired', 'superseded'],
}

interface ListDraftRow {
  id: string
  series_id: string
  title: string
  brand: string
  vendor_id: string | null
  recipients: unknown
  sent_document_id: string | null
  created_at: string
  updated_at: string
}

interface ListDocumentRow {
  id: string
  status: SigningDocumentStatus
  version: number
  expires_at: string | null
  updated_at: string
}

interface ListPartyRow {
  document_id: string
  name: string
  role: string
  status: SigningPartyStatus
}

const LIST_DRAFT_COLUMNS = 'id, series_id, title, brand, vendor_id, recipients, sent_document_id, created_at, updated_at'

/** Newest first, at most 100, and says when there were more. Reads in plain steps: no embeds. */
export async function listDrafts(filter: UploadListFilter): Promise<DraftOutcome<{ rows: UploadListRow[]; truncated: boolean }>> {
  const admin = createAdminClient()

  let drafts: ListDraftRow[] = []
  let documents = new Map<string, ListDocumentRow>()
  let truncated = false

  if (filter === 'drafts') {
    const { data, error } = await admin
      .from('signing_upload_drafts')
      .select(LIST_DRAFT_COLUMNS)
      .is('sent_document_id', null)
      .order('updated_at', { ascending: false })
      .limit(LIST_LIMIT + 1)
    if (error) {
      reportRead(error, 'Listing drafts')
      return fail(GENERIC_FAILURE)
    }
    const rows = (data ?? []) as ListDraftRow[]
    truncated = rows.length > LIST_LIMIT
    drafts = rows.slice(0, LIST_LIMIT)
  } else {
    const { data: documentRows, error: documentError } = await admin
      .from('signing_documents')
      .select('id, status, version, expires_at, updated_at')
      .eq('kind', UPLOADED_DOCUMENT_KIND)
      .in('status', STATUSES_BY_FILTER[filter])
      .order('updated_at', { ascending: false })
      .limit(LIST_LIMIT + 1)
    if (documentError) {
      reportWriteError(documentError, { table: 'signing_documents', what: 'Listing uploaded documents' })
      return fail(GENERIC_FAILURE)
    }
    const found = (documentRows ?? []) as ListDocumentRow[]
    truncated = found.length > LIST_LIMIT
    const shown = found.slice(0, LIST_LIMIT)
    documents = new Map(shown.map((row) => [row.id, row]))
    if (shown.length > 0) {
      const { data: draftRows, error: draftError } = await admin
        .from('signing_upload_drafts')
        .select(LIST_DRAFT_COLUMNS)
        .in('sent_document_id', shown.map((row) => row.id))
        .limit(LIST_LIMIT + 1)
      if (draftError) {
        reportRead(draftError, 'Listing sent drafts')
        return fail(GENERIC_FAILURE)
      }
      const byDocument = new Map(((draftRows ?? []) as ListDraftRow[]).map((row) => [row.sent_document_id, row]))
      // Keep the documents' order (newest first); a document with no draft is not one of ours.
      drafts = shown.map((row) => byDocument.get(row.id)).filter((row): row is ListDraftRow => Boolean(row))
    }
  }

  // The people on each sent document.
  const partiesByDocument = new Map<string, ListPartyRow[]>()
  if (documents.size > 0) {
    const { data: partyRows, error: partyError } = await admin
      .from('signing_parties')
      .select('document_id, name, role, status')
      .in('document_id', [...documents.keys()])
      .limit(1000)
    if (partyError) {
      reportWriteError(partyError, { table: 'signing_parties', what: 'Listing the signers of uploaded documents' })
      return fail(GENERIC_FAILURE)
    }
    for (const party of (partyRows ?? []) as ListPartyRow[]) {
      const list = partiesByDocument.get(party.document_id) ?? []
      list.push(party)
      partiesByDocument.set(party.document_id, list)
    }
  }

  // Client names.
  const vendorIds = [...new Set(drafts.map((row) => row.vendor_id).filter((id): id is string => Boolean(id)))]
  const vendorNames = new Map<string, string>()
  if (vendorIds.length > 0) {
    const { data: vendorRows, error: vendorError } = await admin.from('invoice_vendors').select('id, name').in('id', vendorIds).limit(LIST_LIMIT)
    if (vendorError) {
      reportWriteError(vendorError, { table: 'invoice_vendors', what: 'Reading client names for the documents list' })
      return fail(GENERIC_FAILURE)
    }
    for (const vendor of (vendorRows ?? []) as Array<{ id: string; name: string }>) vendorNames.set(vendor.id, vendor.name)
  }

  // Version numbers of drafts that are not sent yet: their place in their series.
  const versionOfDraft = new Map<string, number>()
  if (filter === 'drafts' && drafts.length > 0) {
    const { data: seriesRows, error: seriesError } = await admin
      .from('signing_upload_drafts')
      .select('id, series_id, created_at')
      .in('series_id', [...new Set(drafts.map((row) => row.series_id))])
      .order('created_at', { ascending: true })
      .limit(1000)
    if (seriesError) {
      reportRead(seriesError, 'Reading series for the drafts list')
      return fail(GENERIC_FAILURE)
    }
    const seen = new Map<string, number>()
    for (const row of (seriesRows ?? []) as Array<{ id: string; series_id: string }>) {
      const place = (seen.get(row.series_id) ?? 0) + 1
      seen.set(row.series_id, place)
      versionOfDraft.set(row.id, place)
    }
  }

  const rows: UploadListRow[] = []
  for (const draft of drafts) {
    const recipients = z.array(storedRecipientSchema).safeParse(draft.recipients)
    if (!recipients.success || (draft.brand !== 'staff' && draft.brand !== 'guest')) {
      console.error('[signing-uploads] A draft in the list could not be read back', { draftId: draft.id })
      continue
    }
    const document = draft.sent_document_id ? documents.get(draft.sent_document_id) : undefined
    const parties = document ? (partiesByDocument.get(document.id) ?? []) : []
    const outside = parties.filter((party) => party.role !== 'company')
    rows.push({
      draftId: draft.id,
      seriesId: draft.series_id,
      title: draft.title,
      brand: draft.brand as SigningBrand,
      version: document?.version ?? versionOfDraft.get(draft.id) ?? 1,
      documentId: document?.id ?? null,
      status: document ? uploadedDocumentStatus({ status: document.status }, parties) : 'draft',
      signerNames: document ? outside.map((party) => party.name) : recipients.data.map((recipient) => recipient.name),
      signedCount: outside.filter((party) => party.status === 'signed').length,
      signerCount: document ? outside.length : recipients.data.length,
      updatedAt: document?.updated_at ?? draft.updated_at,
      expiresAt: document?.expires_at ?? null,
      vendorName: draft.vendor_id ? (vendorNames.get(draft.vendor_id) ?? null) : null,
    })
  }
  return { ok: true, data: { rows, truncated } }
}
