/**
 * What an uploaded document keeps in `signing_documents.context.upload`, written once by Send
 * and read by the emails, the finished copy and the record page. One shape, one reader, so the
 * stream that writes it and the streams that read it cannot drift apart. Pure: no server imports.
 *
 * Keys are snake_case because they are JSON in the database, like the event `meta` keys.
 */
export interface UploadedDocumentContext {
  draft_id: string
  /** The owner's personal message to the signers, or null. */
  message: string | null
  /** The sender's name as the signers' emails show it. */
  sender_name: string | null
  /** SHA-256 of the processed original (what the owner signed off). */
  original_sha256: string
  /** SHA-256 of the file as first uploaded. */
  uploaded_sha256: string
  page_count: number
  /** signing_parties.id of the owner. */
  owner_party_id: string
}

/** The value to store under `context.upload` at Send. */
export function buildUploadedContext(input: UploadedDocumentContext): { upload: UploadedDocumentContext } {
  return { upload: { ...input } }
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Reads `context.upload` back, or null when it is absent or damaged. A reader decides what to do
 * with null (an email falls back to no message and no sender name; the record page says so).
 */
export function readUploadedContext(context: unknown): UploadedDocumentContext | null {
  if (typeof context !== 'object' || context === null) return null
  const upload = (context as Record<string, unknown>).upload
  if (typeof upload !== 'object' || upload === null) return null
  const raw = upload as Record<string, unknown>
  const draftId = textOrNull(raw.draft_id)
  const originalSha256 = textOrNull(raw.original_sha256)
  const uploadedSha256 = textOrNull(raw.uploaded_sha256)
  const ownerPartyId = textOrNull(raw.owner_party_id)
  if (!draftId || !originalSha256 || !uploadedSha256 || !ownerPartyId) return null
  const pageCount = typeof raw.page_count === 'number' && Number.isFinite(raw.page_count) ? raw.page_count : 0
  return {
    draft_id: draftId,
    message: textOrNull(raw.message),
    sender_name: textOrNull(raw.sender_name),
    original_sha256: originalSha256,
    uploaded_sha256: uploadedSha256,
    page_count: pageCount,
    owner_party_id: ownerPartyId,
  }
}
