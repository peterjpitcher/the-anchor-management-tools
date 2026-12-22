'use server'

import { assertWritable } from '@/lib/handover/readOnly'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logAuditEvent } from '@/app/actions/audit'
import { requireSigningUploadsAdmin, type SigningUploadsAdmin } from '@/lib/signing/uploads/access'
import {
  confirmFileUpload,
  createDraft,
  deleteDraft,
  getDraft,
  getNewestDraftIdInSeries,
  listDrafts,
  requestFileUpload,
  saveFields,
  saveRecipients,
  updateDetails,
  type DraftOutcome,
} from '@/lib/signing/uploads/drafts'
import type {
  ActionResult,
  DraftField,
  DraftRecipient,
  UploadDraft,
  UploadListFilter,
  UploadListRow,
} from '@/lib/signing/uploads/types'
import type { SigningBrand } from '@/lib/signing/types'

/**
 * Server actions for uploaded-document drafts (plan B.5, Release 1). Every action starts with
 * requireSigningUploadsAdmin(): a super admin and nobody else. No PDF bytes pass through an
 * action: the browser uploads straight to storage with a signed URL (Vercel stops request bodies
 * over 4.5 MB before they reach a function) and confirmDraftFileUpload checks what was stored.
 */

const RESOURCE = 'signing_upload_draft'
const LIST_PATH = '/documents-to-sign'

type Guard = { admin: SigningUploadsAdmin } | { refusal: ActionResult<never> }

/** The access check, as a result the screen can show instead of an error that Next.js masks. */
async function guard(): Promise<Guard> {
  try {
    return { admin: await requireSigningUploadsAdmin() }
  } catch (error) {
    const message = error instanceof Error && error.message === 'Unauthorized' ? 'Unauthorized' : 'Insufficient permissions'
    return { refusal: { success: false, error: message, code: 'forbidden' } }
  }
}

function toResult<T>(outcome: DraftOutcome<T>): ActionResult<T> {
  if (outcome.ok) return { success: true, data: outcome.data }
  return { success: false, error: outcome.message, ...(outcome.code ? { code: outcome.code } : {}) }
}

function invalid(message: string): ActionResult<never> {
  return { success: false, error: message }
}

async function audit(
  admin: SigningUploadsAdmin,
  operation: 'create' | 'upload' | 'update' | 'delete',
  draftId: string,
  info: Record<string, unknown>
): Promise<void> {
  await logAuditEvent({
    user_id: admin.userId,
    user_email: admin.email ?? undefined,
    operation_type: operation,
    resource_type: RESOURCE,
    resource_id: draftId,
    operation_status: 'success',
    additional_info: info,
  })
}

const idSchema = z.string().uuid('That draft could not be found.')
const expectedSchema = z.string().min(1)

/** Starts a new draft of a document to sign (a title and a sender brand, `staff` for Orange Jelly or `guest` for The Anchor). Pass `seriesId` to start a new version of an existing document. Super admin only. Returns the new draft id. */
export async function createUploadDraft(input: {
  title: string
  brand: SigningBrand
  seriesId?: string
}): Promise<ActionResult<{ draftId: string }>> {
  assertWritable('signing')
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z
    .object({ title: z.string(), brand: z.enum(['staff', 'guest']), seriesId: z.string().uuid().optional() })
    .safeParse(input)
  if (!parsed.success) return invalid('Those details cannot be saved.')

  const created = await createDraft({ ...parsed.data, createdBy: access.admin.userId })
  if (!created.ok) return toResult(created)

  await audit(access.admin, 'create', created.data.id, { brand: created.data.brand, seriesId: created.data.seriesId })
  revalidatePath(LIST_PATH)
  return { success: true, data: { draftId: created.data.id } }
}

/** Asks for a one-time upload token so a browser can send a PDF (up to 20 MB) straight to storage. Agents cannot use it: the upload is a browser-to-storage step. Super admin only. */
export async function requestDraftFileUpload(input: {
  draftId: string
  fileName: string
  fileSize: number
}): Promise<ActionResult<{ uploadId: string; path: string; token: string }>> {
  assertWritable('signing')
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z.object({ draftId: idSchema, fileName: z.string(), fileSize: z.number() }).safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'That file cannot be uploaded.')

  return toResult(await requestFileUpload(parsed.data))
}

/** Checks the PDF a browser stored (size, type, page count, password, form fields) and attaches it to the draft. Needs a prior browser upload, so agents cannot use it. Super admin only. */
export async function confirmDraftFileUpload(input: { draftId: string; uploadId: string }): Promise<ActionResult<{ draft: UploadDraft }>> {
  assertWritable('signing')
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z.object({ draftId: idSchema, uploadId: z.string().uuid('The upload could not be found.') }).safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'That upload cannot be confirmed.')

  const confirmed = await confirmFileUpload(parsed.data)
  if (!confirmed.ok) return toResult(confirmed)

  await audit(access.admin, 'upload', confirmed.data.id, {
    pageCount: confirmed.data.pageCount,
    originalSha256: confirmed.data.originalSha256,
  })
  revalidatePath(LIST_PATH)
  return { success: true, data: { draft: confirmed.data } }
}

/** Reads one draft of a document to sign: file details, people, placed fields and sign-off. `code: 'not_found'` means no such draft; any other failure is a read error. Super admin only. */
export async function getUploadDraft(draftId: string): Promise<ActionResult<UploadDraft>> {
  const access = await guard()
  if ('refusal' in access) return access.refusal
  // A malformed id is answered by getDraft as `not_found`, the same as an id that matches nothing.
  return toResult(await getDraft(draftId))
}

/**
 * The id of the newest draft (version) in a document series, for the series page to open.
 * `code: 'not_found'` when the series has no draft; any other failure is a read error.
 */
export async function getNewestUploadDraftInSeries(seriesId: string): Promise<ActionResult<{ draftId: string }>> {
  const access = await guard()
  if ('refusal' in access) return access.refusal
  return toResult(await getNewestDraftIdInSeries(seriesId))
}

/** Lists documents to sign for one tab: `drafts`, `out` (out for signing), `completed` or `closed` (declined, withdrawn, expired, replaced). Newest 100, with `truncated` set when there are more. Super admin only. */
export async function listUploadDrafts(filter: UploadListFilter): Promise<ActionResult<{ rows: UploadListRow[]; truncated: boolean }>> {
  const access = await guard()
  if ('refusal' in access) return access.refusal
  const parsed = z.enum(['drafts', 'out', 'completed', 'closed']).safeParse(filter)
  if (!parsed.success) return invalid('That list does not exist.')
  return toResult(await listDrafts(parsed.data))
}

/** Changes a draft's title, brand, message or linked client. Needs the draft's last `updatedAt` as `expectedUpdatedAt`; a changed draft returns `code: 'stale'`. A sent draft cannot be changed. Super admin only. */
export async function updateDraftDetails(input: {
  draftId: string
  expectedUpdatedAt: string
  title?: string
  brand?: SigningBrand
  message?: string | null
  vendorId?: string | null
}): Promise<ActionResult<{ draft: UploadDraft }>> {
  assertWritable('signing')
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z.object({ draftId: idSchema, expectedUpdatedAt: expectedSchema }).passthrough().safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'Those details cannot be saved.')

  const { draftId, expectedUpdatedAt, ...details } = input
  const updated = await updateDetails(draftId, expectedUpdatedAt, {
    ...(details.title !== undefined ? { title: details.title } : {}),
    ...(details.brand !== undefined ? { brand: details.brand } : {}),
    ...(details.message !== undefined ? { message: details.message } : {}),
    ...(details.vendorId !== undefined ? { vendorId: details.vendorId } : {}),
  })
  if (!updated.ok) return toResult(updated)

  await audit(access.admin, 'update', draftId, { changed: Object.keys(details).filter((key) => details[key as keyof typeof details] !== undefined) })
  revalidatePath(LIST_PATH)
  return { success: true, data: { draft: updated.data } }
}

/** Replaces the people who must sign (at most 6). Needs `expectedUpdatedAt`. Clears the owner's sign-off. A sent draft cannot be changed. Super admin only. */
export async function saveDraftRecipients(input: {
  draftId: string
  expectedUpdatedAt: string
  recipients: DraftRecipient[]
}): Promise<ActionResult<{ draft: UploadDraft }>> {
  assertWritable('signing')
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z
    .object({ draftId: idSchema, expectedUpdatedAt: expectedSchema, recipients: z.array(z.record(z.string(), z.unknown())) })
    .safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'Those people cannot be saved.')

  const saved = await saveRecipients(input.draftId, input.expectedUpdatedAt, input.recipients)
  if (!saved.ok) return toResult(saved)

  // Counts only: names and email addresses stay out of the audit log.
  await audit(access.admin, 'update', input.draftId, { recipients: saved.data.recipients.length, fields: saved.data.fields.length })
  revalidatePath(LIST_PATH)
  return { success: true, data: { draft: saved.data } }
}

/** Replaces the fields placed on the pages. Needs `expectedUpdatedAt`. Clears the owner's sign-off. A sent draft cannot be changed. Super admin only. */
export async function saveDraftFields(input: {
  draftId: string
  expectedUpdatedAt: string
  fields: DraftField[]
}): Promise<ActionResult<{ draft: UploadDraft }>> {
  assertWritable('signing')
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z
    .object({ draftId: idSchema, expectedUpdatedAt: expectedSchema, fields: z.array(z.record(z.string(), z.unknown())) })
    .safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'Those fields cannot be saved.')

  const saved = await saveFields(input.draftId, input.expectedUpdatedAt, input.fields)
  if (!saved.ok) return toResult(saved)

  await audit(access.admin, 'update', input.draftId, { fields: saved.data.fields.length })
  revalidatePath(LIST_PATH)
  return { success: true, data: { draft: saved.data } }
}

/** Deletes an unsent draft and its stored files. A sent draft cannot be deleted. Super admin only. */
export async function deleteUploadDraft(input: { draftId: string }): Promise<ActionResult> {
  assertWritable('signing')
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z.object({ draftId: idSchema }).safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'That draft could not be found.')

  const deleted = await deleteDraft(parsed.data.draftId)
  if (!deleted.ok) return toResult(deleted)

  await audit(access.admin, 'delete', parsed.data.draftId, {})
  revalidatePath(LIST_PATH)
  return { success: true }
}
