import { createHash } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { SIGNED_DOCUMENTS_BUCKET } from '@/lib/signing/types'
import { SIGNED_DOCUMENTS_UPLOAD_PREFIX } from './limits'

/**
 * Storage for uploaded documents (bucket `signed-documents`, all private). Server only.
 *
 * Every path is built here from ids this module has checked, never taken from the browser. Each
 * upload attempt gets its own folder because uploads use `upsert: false`: a replaced file needs a
 * new path, and the old object is deleted once the draft row points at the new one
 * (plan A.8). Failures are reported field by field and returned, never thrown or swallowed.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

function requireUuid(value: string, what: string): string {
  if (!isUuid(value)) throw new Error(`Storage path refused: ${what} is not an id`)
  return value.toLowerCase()
}

export function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// ---------------------------------------------------------------------------
// Path builders (plan A.8)
// ---------------------------------------------------------------------------

/** The raw upload, kept for the evidence trail and never served to signers. */
export function uploadedPdfPath(draftId: string, uploadId: string): string {
  return `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/${requireUuid(draftId, 'draft')}/${requireUuid(uploadId, 'upload')}/uploaded.pdf`
}

/** The processed original (form fields flattened, otherwise a byte copy). */
export function originalPdfPath(draftId: string, uploadId: string): string {
  return `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/${requireUuid(draftId, 'draft')}/${requireUuid(uploadId, 'upload')}/original.pdf`
}

/** The owner-signed copy every signer sees. Release 2. */
export function ownerSignedPdfPath(seriesId: string, documentId: string): string {
  return `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/${requireUuid(seriesId, 'series')}/${requireUuid(documentId, 'document')}/document.pdf`
}

/** A signer's re-encoded signature image. Release 2. */
export function signatureImagePath(seriesId: string, documentId: string, partyId: string): string {
  return `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/${requireUuid(seriesId, 'series')}/${requireUuid(documentId, 'document')}/signatures/${requireUuid(partyId, 'party')}.png`
}

/**
 * The signature image a signer's signature is recorded against: the fingerprint is in the name, so
 * the file at this path can never change. `signatureImagePath` is only scratch space the signer
 * can still replace until they sign.
 */
export function recordedSignatureImagePath(seriesId: string, documentId: string, partyId: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('A signature image fingerprint is a 64-character SHA-256')
  return `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/${requireUuid(seriesId, 'series')}/${requireUuid(documentId, 'document')}/signatures/${requireUuid(partyId, 'party')}-${sha256}.png`
}

/** The finished copy. Release 2. */
export function signedPdfPath(seriesId: string, documentId: string): string {
  return `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/${requireUuid(seriesId, 'series')}/${requireUuid(documentId, 'document')}/signed.pdf`
}

/** A staff member's saved signature. The fingerprint is in the path, so a new image is a new path. */
export function userSignaturePath(userId: string, imageSha256: string): string {
  if (!SHA256_PATTERN.test(imageSha256)) throw new Error('Storage path refused: not a fingerprint')
  return `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/user-signatures/${requireUuid(userId, 'user')}/${imageSha256}.png`
}

/**
 * True only for `signing_upload/{draftId}/{uploadId}/(uploaded|original).pdf`. A path read from
 * the database is checked with this before anything is deleted, so a corrupt row can never point
 * a delete at another draft's file or a sent document's copy.
 */
export function isPathOwnedByDraft(path: unknown, draftId: string): boolean {
  if (typeof path !== 'string' || !isUuid(draftId)) return false
  const match = /^signing_upload\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/(uploaded|original)\.pdf$/i.exec(path)
  if (!match) return false
  return isUuid(match[1]) && isUuid(match[2]) && match[1].toLowerCase() === draftId.toLowerCase()
}

/** The upload folder (`signing_upload/{draftId}/{uploadId}`) of an owned path, else null. */
export function uploadFolderOf(path: string, draftId: string): string | null {
  if (!isPathOwnedByDraft(path, draftId)) return null
  return path.slice(0, path.lastIndexOf('/'))
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

interface StorageErrorLike {
  message?: string
  statusCode?: string | number
  status?: string | number
  error?: string
}

/** Field by field, because an error object stringified whole loses its message. */
function report(what: string, path: string | null, error: unknown): void {
  const fields = (error ?? {}) as StorageErrorLike
  console.error(`[signing-uploads storage] ${what} failed`, {
    path,
    message: error instanceof Error ? error.message : (fields.message ?? String(error)),
    statusCode: fields.statusCode ?? fields.status ?? null,
    error: fields.error ?? null,
  })
}

function isNotFound(error: unknown): boolean {
  const fields = (error ?? {}) as StorageErrorLike
  const status = String(fields.statusCode ?? fields.status ?? '')
  return status === '404' || /not found|no such object/i.test(fields.message ?? '')
}

function isAlreadyThere(error: unknown): boolean {
  const fields = (error ?? {}) as StorageErrorLike
  const status = String(fields.statusCode ?? fields.status ?? '')
  return status === '409' || /already exists|duplicate/i.test(fields.message ?? '') || /duplicate/i.test(fields.error ?? '')
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export type ReadObjectResult =
  | { ok: true; bytes: Buffer; sha256: string }
  | { ok: false; reason: 'missing' | 'failed' | 'mismatch' }

/** Downloads an object. With `expectedSha256`, a different fingerprint is `mismatch`. */
export async function readObject(path: string, expectedSha256?: string | null): Promise<ReadObjectResult> {
  try {
    const { data, error } = await createAdminClient().storage.from(SIGNED_DOCUMENTS_BUCKET).download(path)
    if (error || !data) {
      if (isNotFound(error)) return { ok: false, reason: 'missing' }
      report('Reading a file', path, error)
      return { ok: false, reason: 'failed' }
    }
    const bytes = Buffer.from(await data.arrayBuffer())
    const sha256 = sha256Hex(bytes)
    if (expectedSha256 && sha256 !== expectedSha256) {
      console.error('[signing-uploads storage] A stored file does not match its fingerprint', { path })
      return { ok: false, reason: 'mismatch' }
    }
    return { ok: true, bytes, sha256 }
  } catch (error) {
    report('Reading a file', path, error)
    return { ok: false, reason: 'failed' }
  }
}

export type StatObjectResult = { ok: true; size: number | null } | { ok: false; reason: 'missing' | 'failed' }

/**
 * The stored size of an object from storage metadata, without downloading it, so an oversized
 * file is refused before it is read into memory. `size` is null when storage did not report one.
 */
export async function statObject(path: string): Promise<StatObjectResult> {
  try {
    const { data, error } = await createAdminClient().storage.from(SIGNED_DOCUMENTS_BUCKET).info(path)
    if (error || !data) {
      if (isNotFound(error)) return { ok: false, reason: 'missing' }
      report('Checking a file', path, error)
      return { ok: false, reason: 'failed' }
    }
    return { ok: true, size: typeof data.size === 'number' ? data.size : null }
  } catch (error) {
    report('Checking a file', path, error)
    return { ok: false, reason: 'failed' }
  }
}

export type WriteObjectResult = { ok: true } | { ok: false; alreadyExists: boolean }

/** Uploads bytes. `upsert` is false unless a caller says otherwise (Release 2 signature images). */
export async function writeObject(
  path: string,
  bytes: Buffer,
  options: { contentType: string; upsert?: boolean }
): Promise<WriteObjectResult> {
  try {
    const { error } = await createAdminClient()
      .storage.from(SIGNED_DOCUMENTS_BUCKET)
      .upload(path, bytes, { contentType: options.contentType, upsert: options.upsert === true })
    if (error) {
      const alreadyExists = isAlreadyThere(error)
      if (!alreadyExists) report('Writing a file', path, error)
      return { ok: false, alreadyExists }
    }
    return { ok: true }
  } catch (error) {
    report('Writing a file', path, error)
    return { ok: false, alreadyExists: false }
  }
}

/** Server-side copy. Returns false on any failure. */
export async function copyObject(fromPath: string, toPath: string): Promise<boolean> {
  try {
    const { error } = await createAdminClient().storage.from(SIGNED_DOCUMENTS_BUCKET).copy(fromPath, toPath)
    if (error) {
      report('Copying a file', fromPath, error)
      return false
    }
    return true
  } catch (error) {
    report('Copying a file', fromPath, error)
    return false
  }
}

/** Deletes objects. Returns false when the delete failed; callers treat that as an orphan, not as a failed save. */
export async function removeObjects(paths: string[]): Promise<boolean> {
  if (paths.length === 0) return true
  try {
    const { error } = await createAdminClient().storage.from(SIGNED_DOCUMENTS_BUCKET).remove(paths)
    if (error) {
      report('Removing files', paths[0], error)
      return false
    }
    return true
  } catch (error) {
    report('Removing files', paths[0], error)
    return false
  }
}

export type SignedUploadResult = { ok: true; path: string; token: string } | { ok: false }

/** A one-time URL token for the browser to upload straight to storage (no body through a function). */
export async function createUploadToken(path: string): Promise<SignedUploadResult> {
  try {
    const { data, error } = await createAdminClient()
      .storage.from(SIGNED_DOCUMENTS_BUCKET)
      .createSignedUploadUrl(path, { upsert: false })
    if (error || !data?.token) {
      report('Preparing an upload', path, error)
      return { ok: false }
    }
    return { ok: true, path: data.path ?? path, token: data.token }
  } catch (error) {
    report('Preparing an upload', path, error)
    return { ok: false }
  }
}

/** A short-lived read link, or null when it could not be made. */
export async function createReadUrl(path: string, seconds: number): Promise<string | null> {
  try {
    const { data, error } = await createAdminClient().storage.from(SIGNED_DOCUMENTS_BUCKET).createSignedUrl(path, seconds)
    if (error || !data?.signedUrl) {
      report('Making a read link', path, error)
      return null
    }
    return data.signedUrl
  } catch (error) {
    report('Making a read link', path, error)
    return null
  }
}

/**
 * Removes the raw and processed files of every upload attempt under a draft's own folder, and
 * nothing else: only `uploaded.pdf` and `original.pdf`, only one folder level down. A first
 * version's series id is its own id, so a draft folder can sit beside a sent document's folder;
 * naming the two files keeps `document.pdf`, `signed.pdf` and signature images out of reach.
 * Best effort: false means some objects may be left behind.
 */
export async function removeDraftUploadFiles(draftId: string): Promise<boolean> {
  const folder = `${SIGNED_DOCUMENTS_UPLOAD_PREFIX}/${requireUuid(draftId, 'draft')}`
  try {
    const bucket = createAdminClient().storage.from(SIGNED_DOCUMENTS_BUCKET)
    const { data: entries, error } = await bucket.list(folder, { limit: 1000 })
    if (error) {
      report('Listing a draft folder', folder, error)
      return false
    }
    const paths: string[] = []
    for (const entry of entries ?? []) {
      if (!isUuid(entry.name)) continue
      paths.push(`${folder}/${entry.name}/uploaded.pdf`, `${folder}/${entry.name}/original.pdf`)
    }
    return await removeObjects(paths)
  } catch (error) {
    report('Listing a draft folder', folder, error)
    return false
  }
}
