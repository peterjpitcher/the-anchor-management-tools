'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { revalidatePath } from 'next/cache'
import { logAuditEvent } from '@/app/actions/audit'
import { requireSigningUploadsAdmin, type SigningUploadsAdmin } from '@/lib/signing/uploads/access'
import { MAX_SIGNATURE_IMAGE_BYTES } from '@/lib/signing/uploads/limits'
import { getSavedSignature, removeSignatureImage, saveSignatureImage } from '@/lib/signing/uploads/saved-signature'
import type { ActionResult } from '@/lib/signing/uploads/types'

/**
 * The owner's saved signature image (plan B.5, Release 1). Super admin only, like everything in
 * the section. A signature image is personal data kept with the signing record, so the audit log
 * records that it was saved or removed, never the image.
 */

const RESOURCE = 'signing_user_signature'
const SETTINGS_PATH = '/documents-to-sign/settings'

type Guard = { admin: SigningUploadsAdmin } | { refusal: ActionResult<never> }

async function guard(): Promise<Guard> {
  try {
    return { admin: await requireSigningUploadsAdmin() }
  } catch (error) {
    const message = error instanceof Error && error.message === 'Unauthorized' ? 'Unauthorized' : 'Insufficient permissions'
    return { refusal: { success: false, error: message, code: 'forbidden' } }
  }
}

/** Whether the signed-in super admin has a saved signature image, when it was saved, and a ten-minute preview link. */
export async function getMySavedSignature(): Promise<
  ActionResult<{ hasSignature: boolean; updatedAt: string | null; previewUrl: string | null }>
> {
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const found = await getSavedSignature(access.admin.userId)
  if (!found.ok) return { success: false, error: found.message }
  return { success: true, data: found.data }
}

/** Saves the caller's signature image (field `file`, PNG or JPEG, up to 2 MB, re-encoded). Takes `FormData`, which MCP cannot supply, so agents cannot use it. Super admin only. */
export async function saveMySignatureImage(formData: FormData): Promise<ActionResult<{ updatedAt: string; previewUrl: string }>> {
  const refusal = readOnlyRefusal('signing')
  if (refusal) return { success: false, error: refusal }
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const file = formData.get('file')
  if (!(file instanceof File) || file.size === 0) {
    return { success: false, error: 'Choose an image to upload.', code: 'image_invalid' }
  }
  // Judged on size before the bytes are read; the image is judged again on its bytes in the library.
  if (file.size > MAX_SIGNATURE_IMAGE_BYTES) {
    return { success: false, error: 'That image is too large. Use one under 2 MB.', code: 'image_too_large' }
  }

  const saved = await saveSignatureImage(access.admin.userId, Buffer.from(await file.arrayBuffer()))
  if (!saved.ok) return { success: false, error: saved.message, ...(saved.code ? { code: saved.code } : {}) }

  await logAuditEvent({
    user_id: access.admin.userId,
    user_email: access.admin.email ?? undefined,
    operation_type: 'save_signature',
    resource_type: RESOURCE,
    resource_id: access.admin.userId,
    operation_status: 'success',
    additional_info: { action: 'saved' },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true, data: saved.data }
}

/** Removes the caller's saved signature image. Super admin only. */
export async function removeMySignatureImage(): Promise<ActionResult> {
  const refusal = readOnlyRefusal('signing')
  if (refusal) return { success: false, error: refusal }
  const access = await guard()
  if ('refusal' in access) return access.refusal

  const removed = await removeSignatureImage(access.admin.userId)
  if (!removed.ok) return { success: false, error: removed.message }

  await logAuditEvent({
    user_id: access.admin.userId,
    user_email: access.admin.email ?? undefined,
    operation_type: 'save_signature',
    resource_type: RESOURCE,
    resource_id: access.admin.userId,
    operation_status: 'success',
    additional_info: { action: 'removed' },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}
