import type { CertificateParty } from '../certificate'
import type { SigningDocumentRow, SigningFieldRow } from '../types'

/**
 * NOT BUILT YET (Release 2, stream F). Stub with the final signature; throws until stream F
 * writes the body. Stream A's final build calls it through `generatePDFFromHTML`.
 */

/** The record page for an uploaded document, in the document's brand. Returns HTML. */
export function renderUploadedCertificateHtml(_input: {
  document: SigningDocumentRow
  parties: CertificateParty[]
  fields: SigningFieldRow[]
}): string {
  throw new Error('The uploaded document record page is not built yet (Release 2, stream F).')
}
