'use server'

import { requireSigningUploadsAdmin } from '@/lib/signing/uploads/access'
import {
  activeClients,
  contactsForVendor,
  listForVendor,
  type ClientContactForSigning,
  type ClientOption,
} from '@/lib/signing/uploads/client-link'
import type { DraftOutcome } from '@/lib/signing/uploads/drafts'
import type { ActionResult, UploadListRow } from '@/lib/signing/uploads/types'

/**
 * Server actions that link uploaded documents to an OJ Projects client (plan B.5, Release 3).
 * Every action starts with requireSigningUploadsAdmin(): a super admin and nobody else. For
 * anyone else the result is `code: 'forbidden'`, and the client panel hides itself.
 */

type Refusal = { refusal: ActionResult<never> } | null

async function refuseUnlessSuperAdmin(): Promise<Refusal> {
  try {
    await requireSigningUploadsAdmin()
    return null
  } catch (error) {
    const message = error instanceof Error && error.message === 'Unauthorized' ? 'Unauthorized' : 'Insufficient permissions'
    return { refusal: { success: false, error: message, code: 'forbidden' } }
  }
}

function toResult<T>(outcome: DraftOutcome<T>): ActionResult<T> {
  if (outcome.ok) return { success: true, data: outcome.data }
  return { success: false, error: outcome.message, ...(outcome.code ? { code: outcome.code } : {}) }
}

/** The uploaded documents linked to one client, newest first (at most 50), drafts included. Read only. Super admin only. */
export async function listUploadedDocumentsForClient(vendorId: string): Promise<ActionResult<UploadListRow[]>> {
  const denied = await refuseUnlessSuperAdmin()
  if (denied) return denied.refusal
  return toResult(await listForVendor(vendorId))
}

/** A client's contacts that have an email address, the primary contact first, to offer as signers. Read only. Super admin only. */
export async function getClientContactsForSigning(vendorId: string): Promise<ActionResult<ClientContactForSigning[]>> {
  const denied = await refuseUnlessSuperAdmin()
  if (denied) return denied.refusal
  return toResult(await contactsForVendor(vendorId))
}

/** Active clients, by name, for the client picker on a document. Read only. Super admin only. */
export async function listClientsForSigning(): Promise<ActionResult<ClientOption[]>> {
  const denied = await refuseUnlessSuperAdmin()
  if (denied) return denied.refusal
  return toResult(await activeClients())
}
