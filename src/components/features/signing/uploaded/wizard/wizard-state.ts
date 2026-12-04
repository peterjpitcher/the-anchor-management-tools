import { clampFraction } from '@/lib/signing/uploads/geometry'
import { MIN_FIELD_SIZE, SIGNER_COLOURS } from '@/lib/signing/uploads/fields'
import { MAX_FIELDS, MAX_RECIPIENTS } from '@/lib/signing/uploads/limits'
import { signerColourFor } from '../canvas-math'
import {
  type DraftField,
  type DraftRecipient,
  type UploadFieldType,
} from '@/lib/signing/uploads/types'

/**
 * The pure rules behind the preparation wizard: how the field list and the people list change.
 * Nothing here reads the page, the network or the clock, so each rule is tested on its own.
 */

/* ------------------------------------------------------------------ */
/*  Fields                                                            */
/* ------------------------------------------------------------------ */

export type FieldsAction =
  | { type: 'add'; field: DraftField }
  /** Move or resize. Replaces the field with the same id, clamped to the page. */
  | { type: 'change'; field: DraftField }
  | { type: 'delete'; id: string }
  /** Text fields only: the label the filler sees. */
  | { type: 'relabel'; id: string; label: string | null }
  | { type: 'reassign'; id: string; recipientKey: string }
  /** A signature is always required, so this never switches one off. */
  | { type: 'setRequired'; id: string; required: boolean }
  | { type: 'dropRecipient'; recipientKey: string }
  /** The file now has fewer pages: fields on pages that no longer exist go. */
  | { type: 'dropPagesAfter'; pageCount: number }
  | { type: 'reset'; fields: DraftField[] }

/** Returns the same array when nothing changed, so a save is only scheduled for a real edit. */
export function fieldsReducer(fields: DraftField[], action: FieldsAction): DraftField[] {
  switch (action.type) {
    case 'add': {
      if (fields.length >= MAX_FIELDS) return fields
      if (fields.some((field) => field.id === action.field.id)) return fields
      return [...fields, action.field]
    }
    case 'change': {
      const existing = fields.find((field) => field.id === action.field.id)
      if (!existing) return fields
      const rect = clampFraction(
        { x: action.field.x, y: action.field.y, width: action.field.width, height: action.field.height },
        MIN_FIELD_SIZE[existing.type]
      )
      // Only position and size can change this way: the type, owner and label have their own actions.
      const next: DraftField = { ...existing, ...rect, page: action.field.page }
      const same =
        next.x === existing.x &&
        next.y === existing.y &&
        next.width === existing.width &&
        next.height === existing.height &&
        next.page === existing.page
      return same ? fields : fields.map((field) => (field.id === existing.id ? next : field))
    }
    case 'delete': {
      const next = fields.filter((field) => field.id !== action.id)
      return next.length === fields.length ? fields : next
    }
    case 'relabel': {
      const label = action.label === null ? null : action.label
      return mapField(fields, action.id, (field) =>
        field.type !== 'text' || field.label === label ? field : { ...field, label }
      )
    }
    case 'reassign':
      return mapField(fields, action.id, (field) =>
        field.recipientKey === action.recipientKey ? field : { ...field, recipientKey: action.recipientKey }
      )
    case 'setRequired':
      return mapField(fields, action.id, (field) =>
        field.type === 'signature' || field.required === action.required ? field : { ...field, required: action.required }
      )
    case 'dropRecipient': {
      const next = fields.filter((field) => field.recipientKey !== action.recipientKey)
      return next.length === fields.length ? fields : next
    }
    case 'dropPagesAfter': {
      const next = fields.filter((field) => field.page <= action.pageCount)
      return next.length === fields.length ? fields : next
    }
    case 'reset':
      return action.fields
  }
}

function mapField(fields: DraftField[], id: string, update: (field: DraftField) => DraftField): DraftField[] {
  let changed = false
  const next = fields.map((field) => {
    if (field.id !== id) return field
    const updated = update(field)
    if (updated !== field) changed = true
    return updated
  })
  return changed ? next : fields
}

export const FIELD_TYPE_LABEL: Record<UploadFieldType, string> = {
  signature: 'Signature',
  full_name: 'Full name',
  date_signed: 'Date signed',
  text: 'Text',
  checkbox: 'Tick box',
}

/** One line a person can read: "2 signatures, 1 name, no date field". */
export function describeFieldsFor(fields: DraftField[], recipientKey: string): string {
  const own = fields.filter((field) => field.recipientKey === recipientKey)
  const count = (type: UploadFieldType): number => own.filter((field) => field.type === type).length
  const parts: string[] = []
  const signatures = count('signature')
  const names = count('full_name')
  const dates = count('date_signed')
  const texts = count('text')
  const ticks = count('checkbox')
  parts.push(signatures > 0 ? `${signatures} ${signatures === 1 ? 'signature' : 'signatures'}` : 'no signature field')
  if (names > 0) parts.push(`${names} ${names === 1 ? 'name' : 'names'}`)
  parts.push(dates > 0 ? `${dates} ${dates === 1 ? 'date' : 'dates'}` : 'no date field')
  if (texts > 0) parts.push(`${texts} text ${texts === 1 ? 'box' : 'boxes'}`)
  if (ticks > 0) parts.push(`${ticks} tick ${ticks === 1 ? 'box' : 'boxes'}`)
  return parts.join(', ')
}

/* ------------------------------------------------------------------ */
/*  People                                                            */
/* ------------------------------------------------------------------ */

/** A new outside signer: a private individual, the default. */
export function newRecipient(order: number): DraftRecipient {
  return {
    key: globalThis.crypto.randomUUID(),
    name: '',
    email: '',
    role: 'client',
    signingForCompany: false,
    companyName: null,
    order,
  }
}

/** Positions run 1, 2, 3 with no gaps, whatever was added or removed. */
export function renumberRecipients(recipients: DraftRecipient[]): DraftRecipient[] {
  let changed = false
  const next = recipients.map((recipient, index) => {
    if (recipient.order === index + 1) return recipient
    changed = true
    return { ...recipient, order: index + 1 }
  })
  return changed ? next : recipients
}

export function addRecipient(recipients: DraftRecipient[]): DraftRecipient[] {
  if (recipients.length >= MAX_RECIPIENTS) return recipients
  return [...recipients, newRecipient(recipients.length + 1)]
}

export function updateRecipient(
  recipients: DraftRecipient[],
  key: string,
  patch: Partial<Omit<DraftRecipient, 'key' | 'order'>>
): DraftRecipient[] {
  return recipients.map((recipient) => {
    if (recipient.key !== key) return recipient
    const next = { ...recipient, ...patch }
    // A private individual has no company name, so a stale one never goes to the server.
    if (!next.signingForCompany) next.companyName = null
    return next
  })
}

/** Removes the person and every field that was for them. */
export function removeRecipient(
  recipients: DraftRecipient[],
  fields: DraftField[],
  key: string
): { recipients: DraftRecipient[]; fields: DraftField[] } {
  return {
    recipients: renumberRecipients(recipients.filter((recipient) => recipient.key !== key)),
    fields: fieldsReducer(fields, { type: 'dropRecipient', recipientKey: key }),
  }
}

export function countFieldsFor(fields: DraftField[], recipientKey: string): number {
  return fields.filter((field) => field.recipientKey === recipientKey).length
}

export interface RecipientErrors {
  name?: string
  email?: string
  companyName?: string
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Problems per person, keyed by DraftRecipient.key. A person with no problems is absent. */
export function validateRecipients(recipients: DraftRecipient[]): Record<string, RecipientErrors> {
  const errors: Record<string, RecipientErrors> = {}
  const seen = new Map<string, string>()
  for (const recipient of recipients) {
    const problem: RecipientErrors = {}
    if (!recipient.name.trim()) problem.name = 'Enter their full name.'
    const email = recipient.email.trim().toLowerCase()
    if (!email) {
      problem.email = 'Enter their email address.'
    } else if (!EMAIL_SHAPE.test(email)) {
      problem.email = 'This does not look like an email address.'
    } else if (seen.has(email)) {
      problem.email = 'Another person already uses this email address.'
    } else {
      seen.set(email, recipient.key)
    }
    if (recipient.signingForCompany && !recipient.companyName?.trim()) {
      problem.companyName = 'Enter the company name.'
    }
    if (problem.name || problem.email || problem.companyName) errors[recipient.key] = problem
  }
  return errors
}

export function recipientsAreValid(recipients: DraftRecipient[]): boolean {
  return recipients.length > 0 && Object.keys(validateRecipients(recipients)).length === 0
}

/** What to call someone in a sentence before they have a name. */
export function recipientDisplayName(recipient: Pick<DraftRecipient, 'name' | 'order'>): string {
  return recipient.name.trim() || `Signer ${recipient.order}`
}

/* ------------------------------------------------------------------ */
/*  Colours                                                           */
/* ------------------------------------------------------------------ */

export type SignerColourName = (typeof SIGNER_COLOURS)[number]

/**
 * The colour name for a person. It is the canvas's own rule (canvas-math), so a field box and the
 * dot beside the person's name always match. Returns a NAME, looked up in SIGNER_COLOUR_CLASSES,
 * so no class string is ever built here.
 */
export function signerColourName(recipients: DraftRecipient[], recipientKey: string): SignerColourName {
  return signerColourFor(recipientKey, recipients)
}
