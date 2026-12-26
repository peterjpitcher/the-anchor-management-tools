'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logAuditEvent } from '@/app/actions/audit'
import { sendSigningReminder } from '@/app/actions/signing'
import { requireSigningUploadsAdmin, type SigningUploadsAdmin } from '@/lib/signing/uploads/access'
import { readUploadedRecord, startVersion, withdrawDocument } from '@/lib/signing/uploads/manage'
import type { DraftOutcome } from '@/lib/signing/uploads/drafts'
import type { UploadedDocumentRecord } from '@/lib/signing/uploads/record-types'
import type { ActionResult } from '@/lib/signing/uploads/types'

/**
 * Looking after a sent uploaded document (plan B.5, Release 2). Every action starts with
 * requireSigningUploadsAdmin(): a super admin and nobody else.
 */

const RESOURCE = 'signing_document'
const LIST_PATH = '/documents-to-sign'

type Guard = { admin: SigningUploadsAdmin } | { refusal: ActionResult<never> }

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

const idSchema = z.string().uuid('That document could not be found.')

/** Reads the record of a sent document: status, people, field values, the event trail and the version history. `code: 'not_found'` for a draft that was never sent. Read only. Super admin only. */
export async function getUploadedDocumentRecord(draftId: string): Promise<ActionResult<UploadedDocumentRecord>> {
  const access = await guard()
  if ('refusal' in access) return access.refusal
  const parsed = idSchema.safeParse(draftId)
  if (!parsed.success) return { success: false, error: 'That document could not be found.', code: 'not_found' }
  return toResult(await readUploadedRecord(parsed.data))
}

/** Withdraws a document that is still waiting to be signed. Every link stops working at once and people who had already signed are emailed. Needs a reason. Cannot be undone; a new version can be sent instead. Super admin only. */
export async function withdrawUploadedDocument(input: {
  documentId: string
  reason: string
}): Promise<ActionResult<{ failedNotices: string[] }>> {
  const refusal = readOnlyRefusal('signing')
  if (refusal) return { success: false, error: refusal }
  const access = await guard()
  if ('refusal' in access) return access.refusal
  const parsed = z.object({ documentId: idSchema, reason: z.string() }).safeParse(input)
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }

  const result = await withdrawDocument({ ...parsed.data, userId: access.admin.userId })
  if (!result.ok) return toResult(result)

  await logAuditEvent({
    user_id: access.admin.userId,
    user_email: access.admin.email ?? undefined,
    operation_type: 'void',
    resource_type: RESOURCE,
    resource_id: parsed.data.documentId,
    operation_status: 'success',
    additional_info: { kind: 'uploaded_document', reason: parsed.data.reason.trim(), failedNotices: result.data.failedNotices.length },
  })
  revalidatePath(LIST_PATH)
  return { success: true, data: result.data }
}

/** Starts the next version of a sent document: a new draft in the same series with the same file, people and fields, and no sign-off. Returns the draft id to open. If a newer unsent draft already exists it is returned instead. Super admin only. */
export async function startNewVersion(input: { documentId: string }): Promise<ActionResult<{ draftId: string }>> {
  const refusal = readOnlyRefusal('signing')
  if (refusal) return { success: false, error: refusal }
  const access = await guard()
  if ('refusal' in access) return access.refusal
  const parsed = z.object({ documentId: idSchema }).safeParse(input)
  if (!parsed.success) return { success: false, error: 'That document could not be found.', code: 'not_found' }

  const result = await startVersion({ documentId: parsed.data.documentId, userId: access.admin.userId })
  if (!result.ok) return toResult(result)

  await logAuditEvent({
    user_id: access.admin.userId,
    user_email: access.admin.email ?? undefined,
    operation_type: 'create',
    resource_type: 'signing_upload_draft',
    resource_id: result.data.draftId,
    operation_status: 'success',
    additional_info: { newVersionOf: parsed.data.documentId },
  })
  revalidatePath(LIST_PATH)
  return { success: true, data: result.data }
}

/** Emails one outstanding signer a fresh link (their earlier link stops working). Thin wrapper over the existing signing reminder, behind the super admin check. */
export async function sendUploadedReminder(partyId: string): Promise<ActionResult> {
  const refusal = readOnlyRefusal('signing')
  if (refusal) return { success: false, error: refusal }
  const access = await guard()
  if ('refusal' in access) return access.refusal
  const parsed = z.string().uuid('That person could not be found.').safeParse(partyId)
  if (!parsed.success) return { success: false, error: 'That person could not be found.', code: 'not_found' }

  const result = await sendSigningReminder(parsed.data)
  if (result.error) return { success: false, error: result.error }
  revalidatePath(LIST_PATH)
  return { success: true }
}
