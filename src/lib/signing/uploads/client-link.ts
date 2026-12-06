import { createAdminClient } from '@/lib/supabase/admin'
import { reportWriteError } from '@/lib/supabase/settle-write'
import type { SigningBrand, SigningDocumentStatus, SigningPartyStatus } from '@/lib/signing/types'
import type { DraftOutcome } from './drafts'
import { uploadedDocumentStatus } from './status'
import { isUuid } from './storage'
import type { UploadListRow } from './types'

/**
 * The link between an uploaded document and an OJ Projects client (plan E, Release 3). Server
 * only. Every function assumes the caller has already passed requireSigningUploadsAdmin(); the
 * actions in signing-upload-client.ts do that first. Reads only: a failed read is returned as a
 * failure, never as an empty list. Rows are mapped from snake_case by hand.
 */

/** The documents shown on a client at most. */
const DOCUMENT_LIMIT = 50
const CONTACT_LIMIT = 200
const CLIENT_LIMIT = 500

const GENERIC_FAILURE = 'Something went wrong on our side. Please try again.'
const NOT_FOUND = 'That client could not be found.'

export interface ClientContactForSigning {
  id: string
  name: string | null
  email: string
  role: string | null
  isPrimary: boolean
}

export interface ClientOption {
  id: string
  name: string
}

interface DraftRow {
  id: string
  series_id: string
  title: string
  brand: string
  vendor_id: string | null
  recipients: unknown
  sent_document_id: string | null
  updated_at: string
}

interface DocumentRow {
  id: string
  status: SigningDocumentStatus
  version: number
  expires_at: string | null
  updated_at: string
}

interface PartyRow {
  document_id: string
  name: string
  role: string
  status: SigningPartyStatus
}

function failure<T>(message: string): DraftOutcome<T> {
  return { ok: false, message }
}

function recipientNames(recipients: unknown): string[] {
  if (!Array.isArray(recipients)) return []
  const names: string[] = []
  for (const entry of recipients) {
    const name = entry && typeof entry === 'object' ? (entry as { name?: unknown }).name : null
    if (typeof name === 'string' && name.trim()) names.push(name)
  }
  return names
}

/** A client's uploaded documents, newest first, at most 50: drafts as well as sent ones. */
export async function listForVendor(vendorId: string): Promise<DraftOutcome<UploadListRow[]>> {
  if (!isUuid(vendorId)) return failure(NOT_FOUND)
  const admin = createAdminClient()

  const { data: draftData, error: draftError } = await admin
    .from('signing_upload_drafts')
    .select('id, series_id, title, brand, vendor_id, recipients, sent_document_id, updated_at')
    .eq('vendor_id', vendorId)
    .order('updated_at', { ascending: false })
    .limit(DOCUMENT_LIMIT)
  if (draftError) {
    reportWriteError(draftError, { table: 'signing_upload_drafts', what: 'Listing a client\'s uploaded documents' })
    return failure(GENERIC_FAILURE)
  }
  const drafts = (draftData ?? []) as DraftRow[]
  if (drafts.length === 0) return { ok: true, data: [] }

  const documentIds = drafts.map((draft) => draft.sent_document_id).filter((id): id is string => Boolean(id))
  const documents = new Map<string, DocumentRow>()
  const partiesByDocument = new Map<string, PartyRow[]>()
  if (documentIds.length > 0) {
    const { data: documentData, error: documentError } = await admin
      .from('signing_documents')
      .select('id, status, version, expires_at, updated_at')
      .in('id', documentIds)
      .limit(DOCUMENT_LIMIT)
    if (documentError) {
      reportWriteError(documentError, { table: 'signing_documents', what: 'Reading a client\'s sent documents' })
      return failure(GENERIC_FAILURE)
    }
    for (const row of (documentData ?? []) as DocumentRow[]) documents.set(row.id, row)

    const { data: partyData, error: partyError } = await admin
      .from('signing_parties')
      .select('document_id, name, role, status')
      .in('document_id', documentIds)
      .limit(1000)
    if (partyError) {
      reportWriteError(partyError, { table: 'signing_parties', what: 'Reading the signers of a client\'s documents' })
      return failure(GENERIC_FAILURE)
    }
    for (const party of (partyData ?? []) as PartyRow[]) {
      const list = partiesByDocument.get(party.document_id) ?? []
      list.push(party)
      partiesByDocument.set(party.document_id, list)
    }
  }

  const rows: UploadListRow[] = []
  for (const draft of drafts) {
    if (draft.brand !== 'staff' && draft.brand !== 'guest') continue
    const document = draft.sent_document_id ? documents.get(draft.sent_document_id) : undefined
    // A draft that says it was sent but whose document is missing is not shown as a draft.
    if (draft.sent_document_id && !document) continue
    const parties = document ? (partiesByDocument.get(document.id) ?? []) : []
    const outside = parties.filter((party) => party.role !== 'company')
    rows.push({
      draftId: draft.id,
      seriesId: draft.series_id,
      title: draft.title,
      brand: draft.brand as SigningBrand,
      version: document?.version ?? 1,
      documentId: document?.id ?? null,
      status: document ? uploadedDocumentStatus({ status: document.status }, parties) : 'draft',
      signerNames: document ? outside.map((party) => party.name) : recipientNames(draft.recipients),
      signedCount: outside.filter((party) => party.status === 'signed').length,
      signerCount: document ? outside.length : recipientNames(draft.recipients).length,
      updatedAt: document?.updated_at ?? draft.updated_at,
      expiresAt: document?.expires_at ?? null,
      vendorName: null,
    })
  }
  rows.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  return { ok: true, data: rows }
}

/** A client's contacts who have an email address, the primary contact first. */
export async function contactsForVendor(vendorId: string): Promise<DraftOutcome<ClientContactForSigning[]>> {
  if (!isUuid(vendorId)) return failure(NOT_FOUND)
  const { data, error } = await createAdminClient()
    .from('invoice_vendor_contacts')
    .select('id, name, email, role, is_primary')
    .eq('vendor_id', vendorId)
    .order('is_primary', { ascending: false })
    .order('created_at', { ascending: true })
    .limit(CONTACT_LIMIT)
  if (error) {
    reportWriteError(error, { table: 'invoice_vendor_contacts', what: 'Reading a client\'s contacts for signing' })
    return failure(GENERIC_FAILURE)
  }
  const contacts: ClientContactForSigning[] = []
  for (const row of (data ?? []) as Array<{ id: string; name: string | null; email: string | null; role: string | null; is_primary: boolean | null }>) {
    const email = row.email?.trim() ?? ''
    if (!email) continue
    contacts.push({ id: row.id, name: row.name, email, role: row.role, isPrimary: row.is_primary === true })
  }
  return { ok: true, data: contacts }
}

/** Active clients for the picker, by name. */
export async function activeClients(): Promise<DraftOutcome<ClientOption[]>> {
  const { data, error } = await createAdminClient()
    .from('invoice_vendors')
    .select('id, name')
    .eq('is_active', true)
    .order('name', { ascending: true })
    .limit(CLIENT_LIMIT)
  if (error) {
    reportWriteError(error, { table: 'invoice_vendors', what: 'Reading active clients for the signing picker' })
    return failure(GENERIC_FAILURE)
  }
  return { ok: true, data: ((data ?? []) as Array<{ id: string; name: string }>).map((row) => ({ id: row.id, name: row.name })) }
}
