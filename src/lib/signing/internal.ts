import { reportCronFailure } from '@/lib/cron/alerting'
import { invoiceEmailRouting } from '@/lib/email/invoice-sender'
import { logger } from '@/lib/logger'
import type { createAdminClient } from '@/lib/supabase/admin'
import { SigningError } from './errors'
import { sha256Hex } from './tokens'
import {
  SIGNED_DOCUMENTS_BUCKET,
  type SigningDocumentRow,
  type SigningEventName,
  type SigningEvidence,
  type SigningPartyRow,
} from './types'

/**
 * Helpers shared by service.ts and the uploaded-document modules in uploads/. They sit in their
 * own file so those modules never import service.ts, which imports them. Server only: nothing
 * in a 'use client' file may import this.
 */

export type AdminClient = ReturnType<typeof createAdminClient>

/** Evidence for an event nobody's browser caused (a cron, the owner's own send). */
export const NO_EVIDENCE: SigningEvidence = { ip: null, userAgent: null, city: null, region: null, country: null }

/** Raise something visible on our side. Never throws: an alert that fails must not mask the fault. */
export async function alertSigningFault(what: string, error: unknown, context: Record<string, unknown>): Promise<void> {
  logger.error(`Signing: ${what}`, {
    error: error instanceof Error ? error : new Error(String(error)),
    metadata: context,
  })
  try {
    await reportCronFailure(`signing: ${what}`, error, context)
  } catch {
    // The log line above is the record.
  }
}

export async function insertEvent(
  admin: AdminClient,
  input: {
    documentId: string
    partyId?: string | null
    event: SigningEventName
    actorUserId?: string | null
    evidence?: SigningEvidence
    meta?: Record<string, unknown>
  }
): Promise<void> {
  const evidence = input.evidence ?? NO_EVIDENCE
  const { error } = await admin.from('signing_events').insert({
    document_id: input.documentId,
    party_id: input.partyId ?? null,
    event: input.event,
    actor_user_id: input.actorUserId ?? null,
    ip: evidence.ip,
    user_agent: evidence.userAgent,
    city: evidence.city,
    region: evidence.region,
    country: evidence.country,
    meta: input.meta ?? {},
  })
  if (error) {
    throw new Error(`Could not write signing event ${input.event}: ${error.message}`)
  }
}

export async function loadDocument(admin: AdminClient, documentId: string): Promise<SigningDocumentRow | null> {
  const { data, error } = await admin.from('signing_documents').select('*').eq('id', documentId).maybeSingle()
  if (error) throw new Error(`Could not read the document: ${error.message}`)
  return (data as SigningDocumentRow | null) ?? null
}

export async function loadParties(admin: AdminClient, documentId: string): Promise<SigningPartyRow[]> {
  const { data, error } = await admin
    .from('signing_parties')
    .select('*')
    .eq('document_id', documentId)
    .order('created_at', { ascending: true })
  if (error) throw new Error(`Could not read the signers: ${error.message}`)
  return (data ?? []) as SigningPartyRow[]
}

export function isAlreadyExistsError(error: { message?: string; statusCode?: string | number } | null): boolean {
  if (!error) return false
  return String(error.statusCode ?? '') === '409' || /already exists|duplicate/i.test(error.message ?? '')
}

/**
 * Where a signing email comes from. Orange Jelly's own clients hear from Orange Jelly, the same
 * identity their invoices and quotes come from (owner decision, 28 August 2026). An uploaded
 * document is keyed on kind and brand rather than subject type: the staff brand is Orange Jelly,
 * the guest brand is the Anchor with the venue defaults.
 */
export function emailRoutingFor(document: Pick<SigningDocumentRow, 'subject_type' | 'kind' | 'brand'>): {
  from?: string
  replyTo?: string
  provider?: 'graph'
} {
  if (document.kind === 'uploaded_document') {
    return document.brand === 'staff' ? invoiceEmailRouting() : {}
  }
  if (document.subject_type === 'invoice_vendor' || document.subject_type === 'quote') {
    return invoiceEmailRouting()
  }
  return {}
}

/**
 * The signed copy, checked against the fingerprint recorded when it was made. A file that no
 * longer matches is never downloaded or emailed: the fault is raised instead.
 */
export async function readFinalPdf(admin: AdminClient, document: SigningDocumentRow): Promise<Buffer> {
  if (!document.final_pdf_path) throw new SigningError('not_completed', 'This document has no signed copy yet.')
  const { data, error } = await admin.storage.from(SIGNED_DOCUMENTS_BUCKET).download(document.final_pdf_path)
  if (error || !data) throw new Error(`Could not read the signed copy: ${error?.message ?? 'no data'}`)
  const buffer = Buffer.from(await data.arrayBuffer())
  if (!document.final_sha256 || sha256Hex(buffer) !== document.final_sha256) {
    const mismatch = new SigningError('fingerprint_mismatch', 'The signed copy does not match its fingerprint.')
    await alertSigningFault('signed copy does not match its fingerprint', mismatch, { documentId: document.id })
    throw mismatch
  }
  return buffer
}
