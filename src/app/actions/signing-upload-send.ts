'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { headers } from 'next/headers'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logAuditEvent } from '@/app/actions/audit'
import { readSigningEvidence } from '@/lib/signing/evidence'
import { logger } from '@/lib/logger'
import type { PartyDelivery } from '@/lib/signing/service'
import { requireSigningUploadsAdmin, type SigningUploadsAdmin } from '@/lib/signing/uploads/access'
import { signOffDraft } from '@/lib/signing/uploads/owner-signoff'
import { sendUploadedDocument as sendUploadedDocumentNow } from '@/lib/signing/uploads/send'
import type { ActionResult, UploadDraft } from '@/lib/signing/uploads/types'

/**
 * Server actions for step 4 (the owner signs his part) and Send (plan B.5, Release 2). Every action
 * starts with requireSigningUploadsAdmin(): a super admin and nobody else. A refusal comes back as
 * `{ success: false, error, code: 'forbidden' }`, like every action in this section.
 */

const RESOURCE = 'signing_upload_draft'
const LIST_PATH = '/documents-to-sign'
const SIGNATURES_PATH = '/signatures'
const UNEXPECTED = 'Something went wrong on our side and nothing was sent. Please try again.'

type Guard = { admin: SigningUploadsAdmin } | { refusal: ActionResult<never> }

async function guard(): Promise<Guard> {
  try {
    return { admin: await requireSigningUploadsAdmin() }
  } catch (error) {
    const message = error instanceof Error && error.message === 'Unauthorized' ? 'Unauthorized' : 'Insufficient permissions'
    return { refusal: { success: false, error: message, code: 'forbidden' } }
  }
}

function invalid(message: string): ActionResult<never> {
  return { success: false, error: message }
}

async function audit(admin: SigningUploadsAdmin, operation: 'update' | 'create', draftId: string, info: Record<string, unknown>): Promise<void> {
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

/**
 * Records the owner's own sign-off on a draft (step 4): his typed full name, a tick on the exact
 * agreement wording, and values for his own text and tick fields (`values`, keyed by field id).
 * Needs the draft's last `updatedAt` as `expectedUpdatedAt`. One update writes the values and the
 * sign-off together; changing the file, people or fields afterwards clears it. His address and
 * device are recorded. Super admin only.
 */
export async function signOwnerPart(input: {
  draftId: string
  expectedUpdatedAt: string
  typedName: string
  agreed: true
  agreedText: string
  values: Record<string, string>
}): Promise<ActionResult<{ draft: UploadDraft }>> {
  const refusal = readOnlyRefusal('signing')
  if (refusal) return { success: false, error: refusal }
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z
    .object({
      draftId: idSchema,
      expectedUpdatedAt: z.string().min(1),
      typedName: z.string().max(200),
      agreed: z.literal(true, { message: 'Tick the box to agree before signing.' }),
      agreedText: z.string().min(1),
      values: z.record(z.string(), z.string()),
    })
    .safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'That sign-off cannot be saved.')

  try {
    const outcome = await signOffDraft({
      draftId: parsed.data.draftId,
      expectedUpdatedAt: parsed.data.expectedUpdatedAt,
      userId: access.admin.userId,
      typedName: parsed.data.typedName,
      agreedText: parsed.data.agreedText,
      values: parsed.data.values,
      evidence: readSigningEvidence(await headers()),
    })
    if (!outcome.ok) return { success: false, error: outcome.message, ...(outcome.code ? { code: outcome.code } : {}) }

    // Names and values stay out of the audit log: only that the owner signed off, and against what.
    await audit(access.admin, 'update', parsed.data.draftId, {
      action: 'owner_signoff',
      originalSha256: outcome.data.ownerSignature?.originalSha256 ?? null,
      fieldsSha256: outcome.data.ownerSignature?.fieldsSha256 ?? null,
    })
    revalidatePath(LIST_PATH)
    return { success: true, data: { draft: outcome.data } }
  } catch (error) {
    logger.error('Owner sign-off failed', { error: error instanceof Error ? error : new Error(String(error)), metadata: { draftId: parsed.data.draftId } })
    return invalid('Something went wrong on our side and your sign-off was not saved. Please try again.')
  }
}

/**
 * Sends a signed-off draft: builds the owner-signed PDF, creates the live document and its
 * signing links, records the owner's signature and emails each signer. All or nothing: any failure
 * before the draft is linked withdraws the half-made document and leaves the draft editable.
 * Needs `expectedUpdatedAt`; `code` is `not_signed_off`, `signoff_stale`, `missing_signature_field`,
 * `stale` or `sent` when it is refused. A signer whose email failed is listed in `deliveries` with
 * `email_status: 'failed'`; the document is still live. Super admin only.
 */
export async function sendUploadedDocument(input: {
  draftId: string
  expectedUpdatedAt: string
}): Promise<ActionResult<{ documentId: string; deliveries: PartyDelivery[] }>> {
  const refusal = readOnlyRefusal('signing')
  if (refusal) return { success: false, error: refusal }
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const parsed = z.object({ draftId: idSchema, expectedUpdatedAt: z.string().min(1) }).safeParse(input)
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? 'That document cannot be sent.')

  try {
    const outcome = await sendUploadedDocumentNow({
      draftId: parsed.data.draftId,
      expectedUpdatedAt: parsed.data.expectedUpdatedAt,
      user: { userId: access.admin.userId, email: access.admin.email },
      evidence: readSigningEvidence(await headers()),
    })
    if (!outcome.ok) return { success: false, error: outcome.message, ...(outcome.code ? { code: outcome.code } : {}) }

    await audit(access.admin, 'create', parsed.data.draftId, {
      action: 'send',
      documentId: outcome.data.documentId,
      signers: outcome.data.deliveries.length,
      emailsFailed: outcome.data.deliveries.filter((delivery) => delivery.email_status === 'failed').length,
    })
    revalidatePath(LIST_PATH)
    revalidatePath(SIGNATURES_PATH)
    return { success: true, data: { documentId: outcome.data.documentId, deliveries: outcome.data.deliveries } }
  } catch (error) {
    logger.error('Sending an uploaded document failed', { error: error instanceof Error ? error : new Error(String(error)), metadata: { draftId: parsed.data.draftId } })
    return invalid(UNEXPECTED)
  }
}
