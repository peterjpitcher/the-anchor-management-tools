import { createAdminClient } from '@/lib/supabase/admin'
import { reportWriteError } from '@/lib/supabase/settle-write'
import { normaliseSignatureImage, SignatureImageError } from './images'
import { createReadUrl, removeObjects, userSignaturePath, writeObject } from './storage'
import type { UploadErrorCode } from './types'

/**
 * One saved signature image per staff user (`signing_user_signatures`). Server only. A new image
 * is a new path (its fingerprint is in the name, uploads never overwrite), the row moves to it,
 * and only then is the old object deleted. A failed upload or a failed row write leaves the
 * saved signature exactly as it was.
 */

const TABLE = 'signing_user_signatures'
const COLUMNS = 'user_id, image_path, image_sha256, updated_at'
/** How long the settings page may show the preview. */
export const SIGNATURE_PREVIEW_SECONDS = 10 * 60

const GENERIC_FAILURE = 'Something went wrong on our side and nothing was saved. Please try again.'

export interface SavedSignature {
  hasSignature: boolean
  updatedAt: string | null
  previewUrl: string | null
}

export type SavedSignatureOutcome<T> = { ok: true; data: T } | { ok: false; code?: UploadErrorCode; message: string }

interface SignatureRow {
  user_id: string
  image_path: string
  image_sha256: string
  updated_at: string
}

async function readRow(userId: string): Promise<{ ok: true; row: SignatureRow | null } | { ok: false }> {
  const { data, error } = await createAdminClient().from('signing_user_signatures').select(COLUMNS).eq('user_id', userId).maybeSingle()
  if (error) {
    reportWriteError(error, { table: TABLE, what: 'Reading a saved signature', ids: { userId } })
    return { ok: false }
  }
  return { ok: true, row: (data as SignatureRow | null) ?? null }
}

export async function getSavedSignature(userId: string): Promise<SavedSignatureOutcome<SavedSignature>> {
  const read = await readRow(userId)
  if (!read.ok) return { ok: false, message: 'Your saved signature could not be loaded. Please try again.' }
  if (!read.row) return { ok: true, data: { hasSignature: false, updatedAt: null, previewUrl: null } }
  const previewUrl = await createReadUrl(read.row.image_path, SIGNATURE_PREVIEW_SECONDS)
  // A row we cannot show is reported, not presented as "no signature".
  if (!previewUrl) return { ok: false, message: 'Your saved signature could not be loaded. Please try again.' }
  return { ok: true, data: { hasSignature: true, updatedAt: read.row.updated_at, previewUrl } }
}

/** Reads the saved image's path and fingerprint for Send (Release 2). Null when none is saved. */
export async function getSavedSignatureRecord(userId: string): Promise<SavedSignatureOutcome<{ path: string; sha256: string } | null>> {
  const read = await readRow(userId)
  if (!read.ok) return { ok: false, message: GENERIC_FAILURE }
  return { ok: true, data: read.row ? { path: read.row.image_path, sha256: read.row.image_sha256 } : null }
}

export async function saveSignatureImage(
  userId: string,
  fileBytes: Buffer
): Promise<SavedSignatureOutcome<{ updatedAt: string; previewUrl: string }>> {
  let image: { png: Buffer; sha256: string }
  try {
    image = await normaliseSignatureImage(fileBytes)
  } catch (error) {
    if (error instanceof SignatureImageError) return { ok: false, code: error.code, message: error.message }
    console.error('[signing-uploads] Re-encoding a signature image failed', { message: error instanceof Error ? error.message : String(error) })
    return { ok: false, message: GENERIC_FAILURE }
  }

  const read = await readRow(userId)
  if (!read.ok) return { ok: false, message: GENERIC_FAILURE }
  const previous = read.row

  const path = userSignaturePath(userId, image.sha256)
  const sameAsBefore = previous?.image_path === path

  // The path carries the fingerprint, so an object already there is this very image (an earlier
  // attempt that stored it but did not finish) and is safe to adopt.
  let storedNow = false
  if (!sameAsBefore) {
    const written = await writeObject(path, image.png, { contentType: 'image/png' })
    if (!written.ok && !written.alreadyExists) return { ok: false, message: GENERIC_FAILURE }
    storedNow = written.ok
  }

  const updatedAt = new Date().toISOString()
  if (!sameAsBefore) {
    const { error } = await createAdminClient()
      .from('signing_user_signatures')
      .upsert({ user_id: userId, image_path: path, image_sha256: image.sha256, updated_at: updatedAt }, { onConflict: 'user_id' })
    if (error) {
      reportWriteError(error, { table: TABLE, what: 'Saving a signature', ids: { userId } })
      // The row still points at the old image; the new object is nobody's, unless a request saving
      // this same image (the path is its fingerprint) got its row in first: then it is theirs.
      if (storedNow) {
        const now = await readRow(userId)
        if (now.ok && now.row?.image_path === path) return savedResult(path, updatedAt)
        await removeObjects([path])
      }
      return { ok: false, message: GENERIC_FAILURE }
    }
    if (previous && previous.image_path !== path) {
      // The row has moved: the old object can go, unless a concurrent save has put it back in
      // use. If it cannot go, it is an orphan, already reported.
      const now = await readRow(userId)
      if (now.ok && now.row?.image_path !== previous.image_path) await removeObjects([previous.image_path])
    }
  }

  return savedResult(path, sameAsBefore && previous ? previous.updated_at : updatedAt)
}

async function savedResult(path: string, updatedAt: string): Promise<SavedSignatureOutcome<{ updatedAt: string; previewUrl: string }>> {
  const previewUrl = await createReadUrl(path, SIGNATURE_PREVIEW_SECONDS)
  if (!previewUrl) return { ok: false, message: 'Your signature was saved but could not be shown. Reload the page.' }
  return { ok: true, data: { updatedAt, previewUrl } }
}

export async function removeSignatureImage(userId: string): Promise<SavedSignatureOutcome<undefined>> {
  const read = await readRow(userId)
  if (!read.ok) return { ok: false, message: GENERIC_FAILURE }
  if (!read.row) return { ok: true, data: undefined }

  const { error } = await createAdminClient().from('signing_user_signatures').delete().eq('user_id', userId)
  if (error) {
    reportWriteError(error, { table: TABLE, what: 'Removing a saved signature', ids: { userId } })
    return { ok: false, message: GENERIC_FAILURE }
  }
  await removeObjects([read.row.image_path])
  return { ok: true, data: undefined }
}
