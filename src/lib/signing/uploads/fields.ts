import { MAX_FIELDS } from './limits'
import { clampFraction, toMicro } from './geometry'
import {
  OWNER_RECIPIENT_KEY,
  type DraftField,
  type DraftRecipient,
  type UploadFieldType,
} from './types'

/**
 * Field rules for uploaded documents, shared by the placement screen (to guide the owner) and the
 * server (to refuse a draft that cannot be sent). Pure: nothing here reads the page or the database.
 * All sizes are fractions of the displayed page.
 */

/** The smallest a field can be dragged to, per type. */
export const MIN_FIELD_SIZE: Record<UploadFieldType, { width: number; height: number }> = {
  signature: { width: 0.08, height: 0.03 },
  full_name: { width: 0.08, height: 0.02 },
  date_signed: { width: 0.06, height: 0.02 },
  text: { width: 0.08, height: 0.02 },
  checkbox: { width: 0.015, height: 0.012 },
}

/** The size a field takes when it is first placed, per type. */
export const DEFAULT_FIELD_SIZE: Record<UploadFieldType, { width: number; height: number }> = {
  signature: { width: 0.25, height: 0.06 },
  full_name: { width: 0.25, height: 0.03 },
  date_signed: { width: 0.15, height: 0.03 },
  text: { width: 0.3, height: 0.035 },
  checkbox: { width: 0.025, height: 0.02 },
}

/** Everything a new field needs. x and y are the field's top-left corner as a fraction of the page. */
export interface NewDraftFieldInput {
  type: UploadFieldType
  recipientKey: string
  page: number
  x: number
  y: number
  label?: string | null
}

/** A new field of the default size, moved inside the page if the click was too near an edge. */
export function newDraftField(input: NewDraftFieldInput): DraftField {
  const size = DEFAULT_FIELD_SIZE[input.type]
  const rect = clampFraction({ x: input.x, y: input.y, ...size }, MIN_FIELD_SIZE[input.type])
  const label = input.type === 'text' ? (input.label?.trim() ? input.label.trim() : null) : null
  return {
    id: globalThis.crypto.randomUUID(),
    recipientKey: input.recipientKey,
    type: input.type,
    label,
    // A signature is always required (spec 3.1). Everything else starts optional; the owner
    // switches "required" on where he wants it.
    required: input.type === 'signature',
    page: input.page,
    ...rect,
    value: null,
  }
}

export interface FieldProblem {
  fieldId: string | null
  recipientKey: string | null
  message: string
  blocking: boolean
}

/**
 * Blocking: a signer without a signature field, a field outside the page or on a page that does
 * not exist, a text field with no label, a field for a person who is not in the list, a repeated
 * field id, more than MAX_FIELDS. Warning (blocking: false): a signer with no date_signed field.
 *
 * Positions are judged in millionths, because the database rounds to six places and refuses
 * x + width > 1 after rounding (signing_fields_inside_page).
 *
 * `ownerHasSavedSignature` is part of the input so the caller states what it knows; a missing
 * saved image is dealt with at step 4 (spec 3.1), not here, so it does not block placing fields.
 */
export function checkDraftFields(input: {
  fields: DraftField[]
  recipients: DraftRecipient[]
  pageCount: number
  ownerHasSavedSignature: boolean
}): FieldProblem[] {
  const { fields, recipients, pageCount } = input
  const problems: FieldProblem[] = []
  const known = new Set<string>([OWNER_RECIPIENT_KEY, ...recipients.map((recipient) => recipient.key)])

  if (fields.length > MAX_FIELDS) {
    problems.push({
      fieldId: null,
      recipientKey: null,
      message: `A document can have at most ${MAX_FIELDS} fields.`,
      blocking: true,
    })
  }

  const seen = new Set<string>()
  const MICRO_ONE = 1_000_000
  for (const field of fields) {
    if (seen.has(field.id)) {
      problems.push({ fieldId: field.id, recipientKey: field.recipientKey, message: 'Two fields share the same id.', blocking: true })
    }
    seen.add(field.id)

    if (!known.has(field.recipientKey)) {
      problems.push({
        fieldId: field.id,
        recipientKey: field.recipientKey,
        message: 'A field belongs to someone who is no longer on the list.',
        blocking: true,
      })
    }
    if (!Number.isInteger(field.page) || field.page < 1 || field.page > pageCount) {
      problems.push({ fieldId: field.id, recipientKey: field.recipientKey, message: 'A field is on a page that does not exist.', blocking: true })
    }
    const x = toMicro(field.x)
    const y = toMicro(field.y)
    const width = toMicro(field.width)
    const height = toMicro(field.height)
    const inside =
      Number.isFinite(field.x + field.y + field.width + field.height) &&
      x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= MICRO_ONE && y + height <= MICRO_ONE
    if (!inside) {
      problems.push({ fieldId: field.id, recipientKey: field.recipientKey, message: 'A field sticks out of its page.', blocking: true })
    }
    if (field.type === 'text' && !field.label?.trim()) {
      problems.push({ fieldId: field.id, recipientKey: field.recipientKey, message: 'A text field needs a label.', blocking: true })
    }
  }

  for (const recipient of recipients) {
    const own = fields.filter((field) => field.recipientKey === recipient.key)
    if (!own.some((field) => field.type === 'signature')) {
      problems.push({
        fieldId: null,
        recipientKey: recipient.key,
        message: `${recipient.name.trim() || 'A signer'} needs at least one signature field.`,
        blocking: true,
      })
    }
    if (!own.some((field) => field.type === 'date_signed')) {
      problems.push({
        fieldId: null,
        recipientKey: recipient.key,
        message: `${recipient.name.trim() || 'A signer'} has no date field, so the signed copy will show no date beside their signature.`,
        blocking: false,
      })
    }
  }

  return problems
}

/**
 * The stable text the owner's sign-off fingerprint is taken from (DraftOwnerSignature.fieldsSha256):
 * fields sorted by id, keys in a fixed order, positions in millionths so floating point noise
 * (0.30000000000000004) cannot change it. Includes the owner's own values, because he signs those.
 * Independent of the order the fields are held in and of the order of keys in each object.
 */
export function fieldsFingerprintInput(fields: DraftField[]): string {
  const ordered = [...fields].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return JSON.stringify(
    ordered.map((field) => [
      field.id,
      field.recipientKey,
      field.type,
      field.label,
      field.required,
      field.page,
      toMicro(field.x),
      toMicro(field.y),
      toMicro(field.width),
      toMicro(field.height),
      field.value,
    ])
  )
}

/** Names only. Each is a status tone that already exists in the design system. */
export const SIGNER_COLOURS = ['info', 'success', 'warning', 'primary', 'danger', 'neutral'] as const

/**
 * WHOLE class strings, written out in full so Tailwind can see them. Never build one at runtime
 * (`bg-${colour}-soft` is purged). Each uses tokens from src/app/globals.css.
 */
export const SIGNER_COLOUR_CLASSES: Record<(typeof SIGNER_COLOURS)[number], { box: string; badge: string; dot: string }> = {
  info: {
    box: 'border-info bg-info-soft text-info-fg',
    badge: 'border-info-border bg-info-soft text-info-fg',
    dot: 'bg-info',
  },
  success: {
    box: 'border-success bg-success-soft text-success-fg',
    badge: 'border-success-border bg-success-soft text-success-fg',
    dot: 'bg-success',
  },
  warning: {
    box: 'border-warning bg-warning-soft text-warning-fg',
    badge: 'border-warning-border bg-warning-soft text-warning-fg',
    dot: 'bg-warning',
  },
  primary: {
    box: 'border-primary bg-primary-soft text-primary-soft-fg',
    badge: 'border-primary-border bg-primary-soft text-primary-soft-fg',
    dot: 'bg-primary',
  },
  danger: {
    box: 'border-danger bg-danger-soft text-danger-fg',
    badge: 'border-danger-border bg-danger-soft text-danger-fg',
    dot: 'bg-danger',
  },
  neutral: {
    box: 'border-border-strong bg-surface-2 text-text-muted',
    badge: 'border-border bg-surface-2 text-text-muted',
    dot: 'bg-text-muted',
  },
}
