import { randomUUID } from 'node:crypto'
import { sendEmail } from '@/lib/email/emailService'
import { createAdminClient } from '@/lib/supabase/admin'
import { reportWriteError } from '@/lib/supabase/settle-write'
import {
  SIGNING_OPEN_STATUSES,
  type SigningEventRow,
  type SigningFieldRow,
  type SigningPartyRow,
} from '../types'
import { alertSigningFault, insertEvent, type AdminClient } from '../internal'
import {
  emailRoutingFor,
  getSigningDocument,
  voidSigningDocument,
  type SigningDocumentSummary,
} from '../service'
import { SigningError } from '../errors'
import { readUploadedContext } from './context'
import { createDraft, deleteDraft, getDraft, getNewestDraftIdInSeries, type DraftOutcome } from './drafts'
import { buildUploadedWithdrawnEmail } from './emails'
import type {
  UploadedDocumentRecord,
  UploadedRecordEvent,
  UploadedRecordField,
  UploadedRecordVersion,
} from './record-types'
import { uploadedDocumentStatus } from './status'
import { copyObject, originalPdfPath, removeObjects, uploadedPdfPath, uploadFolderOf } from './storage'
import { UPLOADED_DOCUMENT_KIND, type DraftField, type UploadDraft, type UploadErrorCode } from './types'

/**
 * Looking after a sent uploaded document: the record view's data, withdrawing it, and starting a
 * new version (plan D.5). Server only. Callers have already passed requireSigningUploadsAdmin().
 * Every write reads its own result; nothing here reports success for a write that did not land.
 */

const GENERIC_FAILURE = 'Something went wrong on our side. Please try again.'

function fail<T = never>(message: string, code?: UploadErrorCode): DraftOutcome<T> {
  return code ? { ok: false, code, message } : { ok: false, message }
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

type VersionDraftRow = { id: string; sent_document_id: string | null; created_at: string }
type VersionDocumentRow = {
  id: string
  version: number
  status: SigningDocumentSummary['status']
  sent_at: string | null
  completed_at: string | null
}
type VersionPartyRow = { document_id: string; role: string; status: SigningPartyRow['status'] }

async function readVersions(admin: AdminClient, draft: UploadDraft): Promise<UploadedRecordVersion[] | null> {
  const { data: draftRows, error: draftError } = await admin
    .from('signing_upload_drafts')
    .select('id, sent_document_id, created_at')
    .eq('series_id', draft.seriesId)
    .order('created_at', { ascending: true })
    .limit(200)
  if (draftError) {
    reportWriteError(draftError, { table: 'signing_upload_drafts', what: 'Reading the versions of a document' })
    return null
  }
  const drafts = (draftRows ?? []) as VersionDraftRow[]
  const documentIds = drafts.map((row) => row.sent_document_id).filter((id): id is string => Boolean(id))

  const documents = new Map<string, VersionDocumentRow>()
  const parties = new Map<string, VersionPartyRow[]>()
  if (documentIds.length > 0) {
    const { data: documentRows, error: documentError } = await admin
      .from('signing_documents')
      .select('id, version, status, sent_at, completed_at')
      .in('id', documentIds)
    if (documentError) {
      reportWriteError(documentError, { table: 'signing_documents', what: 'Reading the versions of a document' })
      return null
    }
    for (const row of (documentRows ?? []) as VersionDocumentRow[]) documents.set(row.id, row)

    const { data: partyRows, error: partyError } = await admin
      .from('signing_parties')
      .select('document_id, role, status')
      .in('document_id', documentIds)
      .limit(1000)
    if (partyError) {
      reportWriteError(partyError, { table: 'signing_parties', what: 'Reading the signers of earlier versions' })
      return null
    }
    for (const row of (partyRows ?? []) as VersionPartyRow[]) {
      const list = parties.get(row.document_id) ?? []
      list.push(row)
      parties.set(row.document_id, list)
    }
  }

  const versions = drafts.map((row, index): UploadedRecordVersion => {
    const document = row.sent_document_id ? documents.get(row.sent_document_id) : undefined
    return {
      draftId: row.id,
      documentId: document?.id ?? null,
      version: document?.version ?? index + 1,
      status: document ? uploadedDocumentStatus(document, parties.get(document.id) ?? []) : 'draft',
      sentAt: document?.sent_at ?? null,
      completedAt: document?.completed_at ?? null,
      isThis: row.id === draft.id,
    }
  })
  return versions.reverse()
}

/** Everything the record view shows for one sent document. Never carries a token or a token hash. */
export async function readUploadedRecord(draftId: string): Promise<DraftOutcome<UploadedDocumentRecord>> {
  const found = await getDraft(draftId)
  if (!found.ok) return found
  const draft = found.data
  if (!draft.sentDocumentId) return fail('This document has not been sent yet.', 'not_found')

  let document: SigningDocumentSummary | null
  try {
    document = await getSigningDocument(draft.sentDocumentId)
  } catch (error) {
    await alertSigningFault('Reading a sent uploaded document', error, { draftId })
    return fail(GENERIC_FAILURE)
  }
  if (!document || document.kind !== UPLOADED_DOCUMENT_KIND) return fail('That document could not be found.', 'not_found')

  const admin = createAdminClient()
  const { data: fieldRows, error: fieldError } = await admin
    .from('signing_fields')
    .select('*')
    .eq('document_id', document.id)
    .order('page', { ascending: true })
    .order('y', { ascending: true })
  if (fieldError) {
    reportWriteError(fieldError, { table: 'signing_fields', what: 'Reading the fields of a sent document', ids: { documentId: document.id } })
    return fail(GENERIC_FAILURE)
  }
  const { data: eventRows, error: eventError } = await admin
    .from('signing_events')
    .select('*')
    .eq('document_id', document.id)
    .order('occurred_at', { ascending: true })
    .limit(500)
  if (eventError) {
    reportWriteError(eventError, { table: 'signing_events', what: 'Reading the trail of a sent document', ids: { documentId: document.id } })
    return fail(GENERIC_FAILURE)
  }
  const versions = await readVersions(admin, draft)
  if (!versions) return fail(GENERIC_FAILURE)

  const partyById = new Map(document.parties.map((party) => [party.id, party]))
  const fields: UploadedRecordField[] = ((fieldRows ?? []) as SigningFieldRow[]).map((row) => {
    const party = partyById.get(row.party_id)
    return { ...row, partyName: party?.name ?? 'Unknown', partyRole: party?.role ?? 'client' }
  })
  const events: UploadedRecordEvent[] = ((eventRows ?? []) as SigningEventRow[]).map((row) => ({
    ...row,
    partyName: row.party_id ? (partyById.get(row.party_id)?.name ?? null) : null,
  }))

  return {
    ok: true,
    data: {
      draft: {
        id: draft.id,
        seriesId: draft.seriesId,
        title: draft.title,
        brand: draft.brand,
        message: draft.message,
        vendorId: draft.vendorId,
        pageCount: draft.pageCount ?? 0,
        pages: draft.pages,
        recipients: draft.recipients,
        ownerSignedAt: draft.ownerSignedAt,
        createdAt: draft.createdAt,
      },
      document,
      status: uploadedDocumentStatus(document, document.parties),
      fields,
      events,
      versions,
    },
  }
}

// ---------------------------------------------------------------------------
// Withdraw
// ---------------------------------------------------------------------------

export interface WithdrawResult {
  /** Names of people who had signed and could not be told. Empty when everyone was told. */
  failedNotices: string[]
}

/**
 * Withdraws a document that is still waiting, then tells each outside signer who had already
 * signed (people who had not signed are not emailed: their link just stops working). The
 * withdrawal stands even when a notice fails; the failures are returned and raised as an alert.
 */
export async function withdrawDocument(input: { documentId: string; userId: string; reason: string }): Promise<DraftOutcome<WithdrawResult>> {
  const reason = input.reason.trim()
  if (!reason) return fail('Say why you are withdrawing this document.')
  if (reason.length > 500) return fail('That reason is too long. Keep it under 500 characters.')

  let document: SigningDocumentSummary | null
  try {
    document = await getSigningDocument(input.documentId)
  } catch (error) {
    await alertSigningFault('Reading a document to withdraw', error, { documentId: input.documentId })
    return fail(GENERIC_FAILURE)
  }
  if (!document || document.kind !== UPLOADED_DOCUMENT_KIND) return fail('That document could not be found.', 'not_found')
  if (!SIGNING_OPEN_STATUSES.includes(document.status)) {
    return fail('Only a document that is still waiting to be signed can be withdrawn.')
  }

  try {
    await voidSigningDocument({ documentId: document.id, userId: input.userId, reason })
  } catch (error) {
    if (error instanceof SigningError) return fail(error.message)
    await alertSigningFault('Withdrawing an uploaded document', error, { documentId: document.id })
    return fail(GENERIC_FAILURE)
  }

  const admin = createAdminClient()
  const upload = readUploadedContext(document.context)
  const failedNotices: string[] = []
  const signed = document.parties.filter((party) => party.role !== 'company' && party.status === 'signed')
  for (const party of signed) {
    if (!party.email) {
      failedNotices.push(party.name)
      await alertSigningFault('A withdrawn document has a signer with no email address', new Error('No email address'), {
        documentId: document.id,
        partyId: party.id,
      })
      continue
    }
    try {
      const email = buildUploadedWithdrawnEmail({
        brand: document.brand,
        recipientName: party.name,
        title: document.title,
        senderName: upload?.sender_name ?? null,
        reason,
      })
      const result = await sendEmail({
        to: party.email,
        subject: email.subject,
        html: email.html,
        text: email.text,
        commType: 'signing_staff_notice',
        customerId: party.customer_id,
        metadata: { signing_document_id: document.id, signing_party_id: party.id },
        ...emailRoutingFor(document),
      })
      if (!result.success) throw new Error(result.error ?? 'Email failed')
      await insertEvent(admin, {
        documentId: document.id,
        partyId: party.id,
        event: 'sent',
        actorUserId: input.userId,
        meta: { what: 'withdrawn_notice', to: party.email },
      })
    } catch (error) {
      failedNotices.push(party.name)
      await alertSigningFault('A withdrawal notice was not sent', error, { documentId: document.id, partyId: party.id })
    }
  }
  return { ok: true, data: { failedNotices } }
}

// ---------------------------------------------------------------------------
// A new version
// ---------------------------------------------------------------------------

/**
 * Starts the next version of a sent document: a new draft in the same series with the same
 * people and fields (new field ids, no values), the same file, and no sign-off, so the owner signs
 * it afresh. When the series already has an unsent newer draft, that draft is returned instead,
 * so a second click never makes a second draft.
 */
export async function startVersion(input: { documentId: string; userId: string }): Promise<DraftOutcome<{ draftId: string }>> {
  let document: SigningDocumentSummary | null
  try {
    document = await getSigningDocument(input.documentId)
  } catch (error) {
    await alertSigningFault('Reading a document to start a new version', error, { documentId: input.documentId })
    return fail(GENERIC_FAILURE)
  }
  if (!document || document.kind !== UPLOADED_DOCUMENT_KIND) return fail('That document could not be found.', 'not_found')

  const draftId = readUploadedContext(document.context)?.draft_id
  if (!draftId) return fail('This document has no draft to copy from.')
  const found = await getDraft(draftId)
  if (!found.ok) return found
  const previous = found.data

  const newest = await getNewestDraftIdInSeries(previous.seriesId)
  if (!newest.ok) return newest
  if (newest.data.draftId !== previous.id) {
    const newer = await getDraft(newest.data.draftId)
    if (!newer.ok) return newer
    if (!newer.data.sentDocumentId) return { ok: true, data: { draftId: newer.data.id } }
    return fail('A newer version of this document has already been sent. Open that one.')
  }

  if (!previous.originalPdfPath) return fail('The original file of this document is missing.', 'no_file')

  const created = await createDraft({ title: previous.title, brand: previous.brand, seriesId: previous.seriesId, createdBy: input.userId })
  if (!created.ok) return created
  const next = created.data

  const undo = async (): Promise<void> => {
    await deleteDraft(next.id)
  }

  // Send reads the raw upload (`uploaded.pdf`) from the folder beside the processed original, to
  // put its fingerprint on the record, so both files move to the new draft's folder.
  const previousFolder = uploadFolderOf(previous.originalPdfPath, previous.id)
  if (!previousFolder) return fail('The original file of this document is missing.', 'no_file')
  const uploadId = randomUUID()
  const copiedTo = originalPdfPath(next.id, uploadId)
  const rawCopiedTo = uploadedPdfPath(next.id, uploadId)
  if (!(await copyObject(previous.originalPdfPath, copiedTo))) {
    await undo()
    return fail(GENERIC_FAILURE)
  }
  if (!(await copyObject(`${previousFolder}/uploaded.pdf`, rawCopiedTo))) {
    await removeObjects([copiedTo])
    await undo()
    return fail(GENERIC_FAILURE)
  }

  const fields: DraftField[] = previous.fields.map((field) => ({ ...field, id: randomUUID(), value: null }))
  const { data, error } = await createAdminClient()
    .from('signing_upload_drafts')
    .update({
      original_pdf_path: copiedTo,
      original_sha256: previous.originalSha256,
      page_count: previous.pageCount,
      pages: previous.pages,
      recipients: previous.recipients,
      fields,
      vendor_id: previous.vendorId,
      updated_at: new Date().toISOString(),
    })
    .eq('id', next.id)
    .select('id')
  if (error || !data || data.length === 0) {
    reportWriteError(error ?? { message: 'No row came back' }, {
      table: 'signing_upload_drafts',
      what: 'Filling a new version from the last one',
      ids: { draftId: next.id },
    })
    await removeObjects([copiedTo, rawCopiedTo])
    await undo()
    return fail(GENERIC_FAILURE)
  }
  return { ok: true, data: { draftId: next.id } }
}
