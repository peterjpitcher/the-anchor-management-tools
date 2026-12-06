import { getSavedSignatureRecord } from './saved-signature'
import { readObject, signatureImagePath, writeObject } from './storage'

/**
 * The owner's saved signature image as it is used at Send. Server only.
 *
 * Send reads the image once, checks it against the fingerprint he signed off with (a replaced
 * image since then is a stale sign-off, not something to quietly use), stamps it into the
 * owner-signed copy, and keeps a copy beside the document at `signatures/{ownerPartyId}.png`
 * with its fingerprint recorded on his party row, so the document never depends on a file he can
 * later replace in settings.
 */

export type OwnerImageRead =
  | { ok: true; png: Buffer; sha256: string }
  | { ok: false; reason: 'none' | 'changed' | 'failed' }

/** Reads the saved image, checking it still is the one `expectedSha256` names. */
export async function readOwnerSignatureImage(userId: string, expectedSha256: string): Promise<OwnerImageRead> {
  const record = await getSavedSignatureRecord(userId)
  if (!record.ok) return { ok: false, reason: 'failed' }
  if (!record.data) return { ok: false, reason: 'none' }
  if (record.data.sha256 !== expectedSha256) return { ok: false, reason: 'changed' }
  const object = await readObject(record.data.path, expectedSha256)
  if (!object.ok) return { ok: false, reason: object.reason === 'mismatch' ? 'changed' : 'failed' }
  return { ok: true, png: object.bytes, sha256: object.sha256 }
}

export type OwnerImageCopy = { ok: true; path: string; sha256: string } | { ok: false }

/** Stores the owner's image beside the document. A new document id means the path is new, so nothing is overwritten. */
export async function storeOwnerSignatureCopy(input: {
  seriesId: string
  documentId: string
  ownerPartyId: string
  png: Buffer
  sha256: string
}): Promise<OwnerImageCopy> {
  const path = signatureImagePath(input.seriesId, input.documentId, input.ownerPartyId)
  const written = await writeObject(path, input.png, { contentType: 'image/png' })
  return written.ok ? { ok: true, path, sha256: input.sha256 } : { ok: false }
}
