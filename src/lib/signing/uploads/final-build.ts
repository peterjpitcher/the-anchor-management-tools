import type { AdminClient } from '../internal'
import type { SigningDocumentRow, SigningPartyRow } from '../types'

/**
 * NOT BUILT YET (Release 2, stream A). Stub with the final signature; throws until stream A
 * writes the body. Must not import `../service` (service.ts imports this file).
 */

/**
 * The finished PDF: each outside signer's stored values stamped onto `source` (the owner-signed
 * copy, already checked against its fingerprint by `readSourcePdf`), then the record page
 * appended. It starts from `source`, never from the original upload.
 */
export async function buildUploadedFinalPdf(_input: {
  admin: AdminClient
  document: SigningDocumentRow
  parties: SigningPartyRow[]
  source: Buffer
}): Promise<Buffer> {
  throw new Error('The uploaded document final build is not built yet (Release 2, stream A).')
}
