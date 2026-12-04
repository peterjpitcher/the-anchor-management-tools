import type { AdminClient } from '../internal'
import type { SigningDocumentRow } from '../types'

/**
 * NOT BUILT YET (Release 2, stream F). Stub with the final signature; throws until stream F
 * writes the body. May import only `../internal` and the email service, never `../service`.
 */

/** One person the finished copy could not be sent to, in the shape `sendCompletedCopies` uses. */
export interface UploadedCopyFailure {
  name: string
  error: string
  /** `soon`: tried again for a few days. `always`: tried again by the daily job. `never`: left for a person. */
  retry: 'soon' | 'always' | 'never'
}

/**
 * Sends the finished PDF to every outside signer and to the owner, attached when it is within
 * `ATTACH_LIMIT_BYTES` for the provider that will carry it, otherwise with the secure link.
 * Returns the failures; an empty list means everyone was sent their copy.
 */
export async function sendUploadedCopies(_input: { admin: AdminClient; document: SigningDocumentRow }): Promise<UploadedCopyFailure[]> {
  throw new Error('Uploaded document copies are not built yet (Release 2, stream F).')
}
