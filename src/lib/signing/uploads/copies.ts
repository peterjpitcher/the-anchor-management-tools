import { resolveEmailProvider, sendEmail } from '@/lib/email/emailService'
import { alertSigningFault, emailRoutingFor, insertEvent, loadParties, readFinalPdf, type AdminClient } from '../internal'
import type { SigningDocumentRow, SigningPartyRow } from '../types'
import { readUploadedContext } from './context'
import { buildCopyLinkUrl, signCopyLink } from './copy-link'
import { buildUploadedCompletedEmail, buildUploadedOwnerCopyEmail } from './emails'
import { ATTACH_LIMIT_BYTES } from './limits'

/**
 * Sending the finished copy of an uploaded document. Imports only `../internal`, the email
 * service and this folder, never `../service` (service.ts imports this file).
 *
 * How a double send is prevented. The caller, `finaliseSigningDocument`, claims the whole step
 * in the database (`copies_sent_at`, set only where it was null) before calling this, so two
 * callers at once send once. Inside the step, every delivery is written to the append-only
 * trail the moment it happens, and a person with a mark (delivered, or possibly delivered) is
 * never sent to again. The caller gives the claim back only for a refusal that definitely sent
 * nothing ('soon' or 'always'), so a second run sends exactly the people with no mark.
 *
 * If a mark cannot be written after an email went, this THROWS rather than returning a failure:
 * a returned 'soon' failure beside it would give the claim back and send that person a second
 * copy. A throw leaves the claim in place and the caller raises an alert naming what happened.
 */

/** Marks on the trail. The first two are read by `service.ts` too: keep the strings as they are. */
const SIGNED_COPY = 'signed_copy'
const SENDER_NOTICE = 'sender_notice'
const OWNER_COPY = 'owner_copy'

/** One person the finished copy could not be sent to, in the shape `sendCompletedCopies` uses. */
export interface UploadedCopyFailure {
  name: string
  error: string
  /** `soon`: tried again for a few days. `always`: tried again by the daily job. `never`: left for a person. */
  retry: 'soon' | 'always' | 'never'
}

type SendResult = Awaited<ReturnType<typeof sendEmail>>

interface Marks {
  /** party ids that have a signed_copy mark (delivered or uncertain). */
  signedCopy: Set<string | null>
  ownerCopy: boolean
  senderNotice: boolean
}

async function readMarks(admin: AdminClient, documentId: string): Promise<Marks> {
  const { data, error } = await admin
    .from('signing_events')
    .select('party_id, meta')
    .eq('document_id', documentId)
    .eq('event', 'sent')
  if (error) throw new Error(`Could not read which copies have gone: ${error.message}`)
  const rows = (data ?? []) as Array<{ party_id: string | null; meta: { what?: string } | null }>
  return {
    signedCopy: new Set(rows.filter((row) => row.meta?.what === SIGNED_COPY).map((row) => row.party_id)),
    ownerCopy: rows.some((row) => row.meta?.what === OWNER_COPY),
    senderNotice: rows.some((row) => row.meta?.what === SENDER_NOTICE),
  }
}

/** Definite refusal: safe to try again. Suspended: wait for the switch. Anything uncertain: a person looks. */
function retryClass(result: SendResult): UploadedCopyFailure['retry'] {
  if (result.uncertain) return 'never'
  return result.code === 'email_suspended' ? 'always' : 'soon'
}

function describeFailure(result: SendResult): string {
  const error = result.error ?? 'failed'
  return result.uncertain ? `${error} (it may have been sent: check before sending again)` : error
}

/**
 * `sendEmail` is documented never to throw. If it does, the request may already have gone, so a
 * throw is reported as uncertain (marked, never sent again automatically), not as a refusal.
 */
async function sendOnce(options: Parameters<typeof sendEmail>[0]): Promise<SendResult> {
  try {
    return await sendEmail(options)
  } catch (error) {
    return { success: false, uncertain: true, error: error instanceof Error ? error.message : String(error) }
  }
}

function fileNameFor(title: string): string {
  return `${title.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'signed-document'}.pdf`
}

/** The owner's address, read here and not through a helper that hides a failed read. */
async function readOwnerEmail(admin: AdminClient, userId: string): Promise<string | null> {
  const { data, error } = await admin.auth.admin.getUserById(userId)
  if (error) throw new Error(error.message)
  return data?.user?.email ?? null
}

/**
 * Sends the finished PDF to every outside signer and to the owner, attached when it is within
 * `ATTACH_LIMIT_BYTES` for the provider that will carry it, otherwise with the secure link.
 * Returns the failures; an empty list means everyone was sent their copy.
 *
 * The old sender notice is not sent for this kind: the owner's copy replaces it, and it is marked
 * as sent so nothing sends it later.
 */
export async function sendUploadedCopies(input: { admin: AdminClient; document: SigningDocumentRow }): Promise<UploadedCopyFailure[]> {
  const { admin, document } = input
  const content = await readFinalPdf(admin, document)
  const fileName = fileNameFor(document.title)

  // One routing for every recipient, so one provider and one cut-off: the one `sendEmail` will
  // use, since it receives the same pin. At the limit exactly, the file is still attached.
  const routing = emailRoutingFor(document)
  const attach = content.length <= ATTACH_LIMIT_BYTES[resolveEmailProvider(routing.provider)]

  const marks = await readMarks(admin, document.id)
  const parties: SigningPartyRow[] = await loadParties(admin, document.id)
  const failures: UploadedCopyFailure[] = []

  if (!marks.senderNotice) {
    try {
      await insertEvent(admin, { documentId: document.id, event: 'sent', meta: { what: SENDER_NOTICE, replaced_by: OWNER_COPY } })
    } catch (markError) {
      // Cosmetic: the notice is never sent for this kind either way. Raised, not fatal.
      await alertSigningFault('could not mark the sender notice as replaced', markError, { documentId: document.id })
    }
  }

  const outside = parties.filter((party) => party.role !== 'company' && party.email)

  for (const party of outside) {
    if (marks.signedCopy.has(party.id) || !party.email) continue
    let token: string | null = null
    let result: SendResult
    try {
      token = attach ? null : signCopyLink(party.id)
      const email = buildUploadedCompletedEmail({
        brand: document.brand,
        recipientName: party.name,
        title: document.title,
        attached: attach,
        copyUrl: token ? buildCopyLinkUrl(token) : null,
      })
      result = await sendOnce({
        to: party.email,
        subject: email.subject,
        html: email.html,
        text: email.text,
        ...(attach ? { attachments: [{ name: fileName, content, contentType: 'application/pdf' }] } : {}),
        commType: 'signing_completed',
        customerId: party.customer_id,
        metadata: { signing_document_id: document.id, signing_party_id: party.id },
        // The stored copy of the email must not hold a working download link.
        ...(token ? { logRedactions: [token] } : {}),
        ...routing,
      })
    } catch (buildError) {
      // Nothing was sent: the email could not be made (no title, no secret). Say so and go on.
      failures.push({ name: party.name, error: buildError instanceof Error ? buildError.message : String(buildError), retry: 'soon' })
      continue
    }

    if (result.success || result.uncertain) {
      // It went, or it may have: record it so no later pass sends it again. A write that fails
      // here throws, on purpose (see the top of the file).
      try {
        await insertEvent(admin, {
          documentId: document.id,
          partyId: party.id,
          event: 'sent',
          meta: {
            what: SIGNED_COPY,
            to: party.email,
            via: attach ? 'attachment' : 'link',
            ...(result.success ? {} : { outcome: 'uncertain', error: result.error ?? null }),
          },
        })
      } catch (markError) {
        throw new Error(
          `The copy to ${party.name} ${result.success ? 'was sent' : 'may have been sent'} but could not be recorded, so nobody else was sent theirs: ${markError instanceof Error ? markError.message : String(markError)}`
        )
      }
      if (result.success) continue
    }
    failures.push({ name: party.name, error: describeFailure(result), retry: retryClass(result) })
  }

  if (!marks.ownerCopy) {
    const ownerFailure = await sendOwnerCopy({ admin, document, parties, outside, attach, content, fileName, routing })
    if (ownerFailure) failures.push(ownerFailure)
  }
  return failures
}

async function sendOwnerCopy(input: {
  admin: AdminClient
  document: SigningDocumentRow
  parties: SigningPartyRow[]
  outside: SigningPartyRow[]
  attach: boolean
  content: Buffer
  fileName: string
  routing: ReturnType<typeof emailRoutingFor>
}): Promise<UploadedCopyFailure | null> {
  const { admin, document, parties, outside, attach, content, fileName, routing } = input
  const who = 'the member of staff who sent it'
  const ownerParty =
    parties.find((party) => party.id === readUploadedContext(document.context)?.owner_party_id) ??
    parties.find((party) => party.role === 'company') ??
    null

  // Read the address first. If it cannot be read, nothing has been sent to the owner and the
  // signers' copies have already gone: say so loudly and let it be tried again.
  let ownerEmail: string | null = null
  try {
    if (!document.created_by) throw new Error('nobody is recorded as having sent this document')
    ownerEmail = await readOwnerEmail(admin, document.created_by)
    if (!ownerEmail) throw new Error('the account that sent this document has no email address')
  } catch (lookupError) {
    const reason = `The address of whoever sent it could not be read: ${lookupError instanceof Error ? lookupError.message : String(lookupError)}`
    await alertSigningFault('the owner copy of a signed document was not sent', new Error(reason), { documentId: document.id })
    return { name: who, error: reason, retry: 'soon' }
  }

  let token: string | null = null
  let result: SendResult
  try {
    if (!attach && !ownerParty) throw new Error('the owner is not on the document, so a download link cannot be made')
    token = attach || !ownerParty ? null : signCopyLink(ownerParty.id)
    const email = buildUploadedOwnerCopyEmail({
      // Staff notices go to the owner in the staff (Orange Jelly) brand, whatever the document's
      // brand. Signer emails keep the document's brand.
      brand: 'staff',
      title: document.title,
      signerNames: outside.map((party) => party.name),
      attached: attach,
      copyUrl: token ? buildCopyLinkUrl(token) : null,
    })
    result = await sendOnce({
      to: ownerEmail,
      subject: email.subject,
      html: email.html,
      text: email.text,
      ...(attach ? { attachments: [{ name: fileName, content, contentType: 'application/pdf' }] } : {}),
      commType: 'signing_completed',
      metadata: { signing_document_id: document.id, signing_party_id: ownerParty?.id ?? null },
      ...(token ? { logRedactions: [token] } : {}),
      ...routing,
    })
  } catch (buildError) {
    return { name: who, error: buildError instanceof Error ? buildError.message : String(buildError), retry: 'soon' }
  }

  if (result.success || result.uncertain) {
    try {
      await insertEvent(admin, {
        documentId: document.id,
        partyId: ownerParty?.id ?? null,
        event: 'sent',
        meta: {
          what: OWNER_COPY,
          to: ownerEmail,
          via: attach ? 'attachment' : 'link',
          ...(result.success ? {} : { outcome: 'uncertain', error: result.error ?? null }),
        },
      })
    } catch (markError) {
      throw new Error(
        `The owner copy ${result.success ? 'was sent' : 'may have been sent'} but could not be recorded: ${markError instanceof Error ? markError.message : String(markError)}`
      )
    }
    if (result.success) return null
  }
  return { name: who, error: describeFailure(result), retry: retryClass(result) }
}
