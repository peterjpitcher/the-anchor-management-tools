import type { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { insertEvent } from '@/lib/signing/internal'
import {
  linkNotValid,
  messageForState,
  signingError,
  type PublicSigningRequest,
} from '@/lib/signing/public-request'
import type { SigningEvidence } from '@/lib/signing/types'
import type { SigningPartyContext } from '@/lib/signing/service'
import { MAX_TEXT_VALUE_LENGTH } from './limits'
import { isUuid } from './storage'
import { UPLOADED_DOCUMENT_KIND, type SignerField, type UploadFieldType } from './types'

/**
 * What a signer may read and write on an uploaded document, over the public signing link. Server
 * only. Every query here carries the document id and party id taken from the resolved link, never
 * from the request, so one signer's link cannot reach another signer's boxes, another document's
 * boxes or the owner's. A field id from the request is only ever a filter on top of those two.
 */

/** Types a signer may type into. Signature, full name and date signed are filled by the database. */
const WRITABLE_TYPES: readonly UploadFieldType[] = ['text', 'checkbox']

const COLUMNS = 'id, type, label, required, page, x, y, width, height, value'

/**
 * Refused in typed values: control characters (tab and new line are allowed) and the line,
 * paragraph and bidirectional-override characters that can disguise stamped text. Built from code
 * points so no invisible character sits in this file.
 */
const REFUSED_RANGES: Array<[number, number]> = [
  [0x00, 0x08],
  [0x0b, 0x0c],
  [0x0e, 0x1f],
  [0x7f, 0x7f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
]

function hasRefusedCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (REFUSED_RANGES.some(([from, to]) => code >= from && code <= to)) return true
  }
  return false
}

/**
 * The gate every uploaded-document signer route passes first. Returns the response to send, or
 * null when the request may go on. An unknown link and a link for some other kind of document
 * get the same neutral answer.
 */
export function gateSignerRequest(
  opened: PublicSigningRequest,
  options: { requireServed?: boolean } = {}
): NextResponse | null {
  const { context, state } = opened
  if (context.document.kind !== UPLOADED_DOCUMENT_KIND) return linkNotValid()
  if (state !== 'ready') {
    const message = state === 'needs_identity_check'
      ? 'Please confirm your date of birth first.'
      : messageForState(state) ?? 'This document is not available.'
    return signingError('NOT_AVAILABLE', message, state === 'needs_identity_check' ? 403 : 410)
  }
  if (options.requireServed && !context.party.document_viewed_at) {
    return signingError('REFUSED', 'Please open the document before you fill it in.', 409, { reason: 'document_not_viewed' })
  }
  return null
}

interface FieldRow {
  id: string
  type: UploadFieldType
  label: string | null
  required: boolean
  page: number
  x: number | string
  y: number | string
  width: number | string
  height: number | string
  value: string | null
}

function toSignerField(row: FieldRow): SignerField {
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    required: row.required,
    page: row.page,
    x: Number(row.x),
    y: Number(row.y),
    width: Number(row.width),
    height: Number(row.height),
    value: row.value,
  }
}

/** The signer's own boxes, and only those. */
export async function listSignerFields(context: SigningPartyContext): Promise<SignerField[]> {
  const { data, error } = await createAdminClient()
    .from('signing_fields')
    .select(COLUMNS)
    .eq('document_id', context.document.id)
    .eq('party_id', context.party.id)
    .order('page', { ascending: true })
    .order('y', { ascending: true })
    .order('x', { ascending: true })
  if (error) throw new Error(`Could not read the fields: ${error.message}`)
  return ((data ?? []) as FieldRow[]).map(toSignerField)
}

export type FieldValueResult =
  | { ok: true; value: string | null }
  | { ok: false; reason: 'not_writable' | 'value_invalid' | 'value_too_long' }

/** Checks a value for a field type. An empty text box clears it (null). Pure. */
export function validateFieldValue(type: UploadFieldType, raw: unknown): FieldValueResult {
  if (!WRITABLE_TYPES.includes(type)) return { ok: false, reason: 'not_writable' }
  if (typeof raw !== 'string') return { ok: false, reason: 'value_invalid' }
  if (type === 'checkbox') {
    return raw === 'true' || raw === 'false' ? { ok: true, value: raw } : { ok: false, reason: 'value_invalid' }
  }
  const text = raw.replace(/\r\n?/g, '\n').trim()
  if (text.length > MAX_TEXT_VALUE_LENGTH) return { ok: false, reason: 'value_too_long' }
  if (hasRefusedCharacter(text)) return { ok: false, reason: 'value_invalid' }
  return { ok: true, value: text === '' ? null : text }
}

/** The database refuses a late change with restrict_violation (23001) from signing_fields_guard. */
export function isFieldClosedError(error: { code?: string | null; message?: string | null }): boolean {
  return error.code === '23001' || /signing_fields: the value cannot change/i.test(error.message ?? '')
}

export type FieldWriteOutcome =
  | { ok: true; filledAt: string | null; stale?: boolean }
  | { ok: false; reason: 'field_not_found' | 'closed' }

/**
 * Writes one value. The party and document are in the update's own filter, so even a field id
 * that exists elsewhere matches nothing. Zero rows back is a refusal, never a success. Any
 * database fault other than the trigger's refusal is thrown for the route to report.
 *
 * `receivedAt` is for an autosave: the moment the request reached us. A box that was written
 * after that moment (by a newer save, or by the final values at signing) is left alone and the
 * answer says `stale`, so a slow older save cannot overwrite what the signature is about to
 * record. Without it the write is unconditional (the final values at signing).
 */
export async function writeFieldValue(input: {
  documentId: string
  partyId: string
  fieldId: string
  value: string | null
  receivedAt?: string
}): Promise<FieldWriteOutcome> {
  const filledAt = input.value === null ? null : new Date().toISOString()
  const base = () =>
    createAdminClient()
      .from('signing_fields')
      .update({ value: input.value, filled_at: filledAt })
      .eq('id', input.fieldId)
      .eq('party_id', input.partyId)
      .eq('document_id', input.documentId)

  // PostgREST refuses a logic-tree (`or`) filter over a column that a mutation does not return
  // ("column signing_fields.filled_at does not exist"), so the guard is two plain updates: first a
  // box nobody has filled, then one last filled no later than this request arrived.
  const attempts: Array<() => PromiseLike<{ data: unknown[] | null; error: { code?: string | null; message: string } | null }>> =
    input.receivedAt
      ? [
          () => base().is('filled_at', null).select('id, filled_at'),
          () => base().lte('filled_at', input.receivedAt as string).select('id, filled_at'),
        ]
      : [() => base().select('id, filled_at')]

  for (const attempt of attempts) {
    const { data, error } = await attempt()
    if (error) {
      if (isFieldClosedError(error)) return { ok: false, reason: 'closed' }
      throw new Error(`Could not save the field: ${error.message}`)
    }
    if (data && data.length > 0) return { ok: true, filledAt }
  }
  // The box was checked to exist just before: with a guard, nothing written means a newer write won.
  return input.receivedAt ? { ok: true, filledAt: null, stale: true } : { ok: false, reason: 'field_not_found' }
}

export type SaveFieldResult =
  | { ok: true; savedAt: string }
  | { ok: false; reason: 'field_not_found' | 'not_writable' | 'value_invalid' | 'value_too_long' | 'closed' }

export async function saveSignerField(
  context: SigningPartyContext,
  fieldId: string,
  value: unknown,
  evidence: SigningEvidence,
  receivedAt: string = new Date().toISOString()
): Promise<SaveFieldResult> {
  // A junk id never reaches the database, so it cannot become a Postgres error we then alert on.
  if (!isUuid(fieldId)) return { ok: false, reason: 'field_not_found' }

  const admin = createAdminClient()
  const { data, error } = await admin
    .from('signing_fields')
    .select('id, type')
    .eq('id', fieldId)
    .eq('party_id', context.party.id)
    .eq('document_id', context.document.id)
    .maybeSingle()
  if (error) throw new Error(`Could not read the field: ${error.message}`)
  // Another signer's box, another document's box and a box that does not exist look the same.
  if (!data) return { ok: false, reason: 'field_not_found' }
  const type = (data as { type: UploadFieldType }).type

  const checked = validateFieldValue(type, value)
  if (!checked.ok) return checked

  const written = await writeFieldValue({
    documentId: context.document.id,
    partyId: context.party.id,
    fieldId,
    value: checked.value,
    receivedAt,
  })
  if (!written.ok) return written
  // A newer write already holds the box. Nothing changed, so nothing is recorded.
  if (written.stale) return { ok: true, savedAt: new Date().toISOString() }

  // The trail records that a box was filled, never what was typed.
  await insertEvent(admin, {
    documentId: context.document.id,
    partyId: context.party.id,
    event: 'field_saved',
    evidence,
    meta: { field_id: fieldId, type, length: checked.value?.length ?? 0 },
  })
  return { ok: true, savedAt: written.filledAt ?? new Date().toISOString() }
}
