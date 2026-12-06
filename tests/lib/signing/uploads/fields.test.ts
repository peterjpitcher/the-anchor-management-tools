import { describe, expect, it } from 'vitest'
import {
  DEFAULT_FIELD_SIZE,
  MIN_FIELD_SIZE,
  SIGNER_COLOURS,
  SIGNER_COLOUR_CLASSES,
  checkDraftFields,
  fieldsFingerprintInput,
  newDraftField,
} from '@/lib/signing/uploads/fields'
import { MAX_FIELDS } from '@/lib/signing/uploads/limits'
import {
  OWNER_RECIPIENT_KEY,
  UPLOAD_FIELD_TYPES,
  type DraftField,
  type DraftRecipient,
} from '@/lib/signing/uploads/types'

const SAM: DraftRecipient = {
  key: 'sam',
  name: 'Sam',
  email: 'sam@example.com',
  role: 'client',
  signingForCompany: false,
  companyName: null,
  order: 1,
}

function field(overrides: Partial<DraftField> & Pick<DraftField, 'id'>): DraftField {
  return {
    recipientKey: 'sam',
    type: 'signature',
    label: null,
    required: true,
    page: 1,
    x: 0.1,
    y: 0.1,
    width: 0.2,
    height: 0.05,
    value: null,
    ...overrides,
  }
}

const check = (fields: DraftField[], recipients: DraftRecipient[] = [SAM], pageCount = 3) =>
  checkDraftFields({ fields, recipients, pageCount, ownerHasSavedSignature: true })

describe('newDraftField', () => {
  it('uses the default size for the type, an id of its own and a required signature', () => {
    const a = newDraftField({ type: 'signature', recipientKey: 'sam', page: 2, x: 0.1, y: 0.1 })
    const b = newDraftField({ type: 'signature', recipientKey: 'sam', page: 2, x: 0.1, y: 0.1 })
    expect(a.id).not.toBe(b.id)
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(a).toMatchObject({ ...DEFAULT_FIELD_SIZE.signature, required: true, value: null, page: 2 })
  })

  it('starts every other type optional and labels only text fields', () => {
    for (const type of UPLOAD_FIELD_TYPES.filter((candidate) => candidate !== 'signature')) {
      expect(newDraftField({ type, recipientKey: 'sam', page: 1, x: 0, y: 0, label: 'Company name' }).required).toBe(false)
    }
    expect(newDraftField({ type: 'text', recipientKey: 'sam', page: 1, x: 0, y: 0, label: '  VAT number ' }).label).toBe('VAT number')
    expect(newDraftField({ type: 'full_name', recipientKey: 'sam', page: 1, x: 0, y: 0, label: 'Ignored' }).label).toBeNull()
  })

  it('moves a field placed on the edge back inside the page', () => {
    const placed = newDraftField({ type: 'text', recipientKey: 'sam', page: 1, x: 0.95, y: 0.99, label: 'A' })
    expect(placed.x + placed.width).toBeLessThanOrEqual(1)
    expect(placed.y + placed.height).toBeLessThanOrEqual(1)
  })

  it('has a minimum smaller than the default for every type', () => {
    for (const type of UPLOAD_FIELD_TYPES) {
      expect(MIN_FIELD_SIZE[type].width).toBeLessThanOrEqual(DEFAULT_FIELD_SIZE[type].width)
      expect(MIN_FIELD_SIZE[type].height).toBeLessThanOrEqual(DEFAULT_FIELD_SIZE[type].height)
    }
  })
})

describe('checkDraftFields', () => {
  it('passes a signer with a signature and a date, with no problem at all', () => {
    expect(check([field({ id: 'f1' }), field({ id: 'f2', type: 'date_signed', required: false })])).toEqual([])
  })

  it('blocks a signer with no signature field, and warns without blocking when there is no date field', () => {
    const none = check([])
    expect(none.filter((problem) => problem.blocking)).toHaveLength(1)
    expect(none.find((problem) => problem.blocking)).toMatchObject({ recipientKey: 'sam' })
    const noDate = check([field({ id: 'f1' })])
    expect(noDate).toHaveLength(1)
    expect(noDate[0]).toMatchObject({ blocking: false, recipientKey: 'sam' })
  })

  it('does not ask the owner for a signature field', () => {
    expect(check([field({ id: 'f1' }), field({ id: 'f2', type: 'date_signed' }), field({ id: 'o1', recipientKey: OWNER_RECIPIENT_KEY, type: 'text', label: 'Company number' })]).filter((problem) => problem.blocking)).toEqual([])
  })

  it('blocks a field on a page that does not exist', () => {
    const problems = check([field({ id: 'f1', page: 4 }), field({ id: 'f2', page: 0 }), field({ id: 'f3', page: 1.5 })])
    expect(problems.filter((problem) => problem.blocking && problem.fieldId)).toHaveLength(3)
  })

  it('blocks a field that sticks out of the page, judged after rounding to six places', () => {
    const ids = (fields: DraftField[]) => check(fields).filter((problem) => problem.blocking && problem.fieldId).map((problem) => problem.fieldId)
    expect(ids([field({ id: 'a', x: 0.9, width: 0.2 })])).toEqual(['a'])
    expect(ids([field({ id: 'b', y: 0.99, height: 0.05 })])).toEqual(['b'])
    expect(ids([field({ id: 'c', x: -0.1 })])).toEqual(['c'])
    expect(ids([field({ id: 'd', width: 0 })])).toEqual(['d'])
    expect(ids([field({ id: 'e', x: Number.NaN })])).toEqual(['e'])
    // 0.3 + 0.7 is 0.9999999999999999 in floating point and exactly 1 in the database: allowed.
    expect(ids([field({ id: 'f', x: 0.3, width: 0.7 })])).toEqual([])
    // One millionth over is refused, as signing_fields_inside_page refuses it.
    expect(ids([field({ id: 'g', x: 0.3, width: 0.700001 })])).toEqual(['g'])
  })

  it('blocks a text field with no label, or a blank one', () => {
    const blocking = (label: string | null) =>
      check([field({ id: 't', type: 'text', required: false, label }), field({ id: 's' })]).filter((problem) => problem.blocking && problem.fieldId === 't')
    expect(blocking(null)).toHaveLength(1)
    expect(blocking('   ')).toHaveLength(1)
    expect(blocking('VAT number')).toHaveLength(0)
  })

  it('blocks a field for someone who is not on the list', () => {
    const problems = check([field({ id: 'f1' }), field({ id: 'g1', recipientKey: 'gone' })])
    expect(problems.filter((problem) => problem.blocking && problem.fieldId === 'g1')).toHaveLength(1)
  })

  it('blocks a repeated field id and more than the maximum number of fields', () => {
    expect(check([field({ id: 'same' }), field({ id: 'same', type: 'date_signed' })]).some((problem) => problem.blocking && problem.fieldId === 'same')).toBe(true)
    const many = Array.from({ length: MAX_FIELDS + 1 }, (_, index) => field({ id: `f${index}`, type: 'date_signed', required: false }))
    expect(check([...many, field({ id: 'sig' })]).some((problem) => problem.blocking && problem.fieldId === null && problem.recipientKey === null)).toBe(true)
  })

  it('judges each signer on their own fields', () => {
    const jo: DraftRecipient = { ...SAM, key: 'jo', name: 'Jo', order: 2 }
    const problems = check([field({ id: 'f1' }), field({ id: 'f2', type: 'date_signed' })], [SAM, jo])
    expect(problems.filter((problem) => problem.blocking).map((problem) => problem.recipientKey)).toEqual(['jo'])
  })
})

describe('fieldsFingerprintInput', () => {
  const a = field({ id: 'a' })
  const b = field({ id: 'b', type: 'text', label: 'VAT number', required: false })

  it('does not depend on the order of the fields or of the keys in each one', () => {
    const reordered: DraftField = {
      value: null, height: 0.05, width: 0.2, y: 0.1, x: 0.1, page: 1, required: true, label: null, type: 'signature', recipientKey: 'sam', id: 'a',
    }
    expect(fieldsFingerprintInput([a, b])).toBe(fieldsFingerprintInput([b, reordered]))
  })

  it('does not change with floating point noise, and does change with anything he signed', () => {
    const base = fieldsFingerprintInput([a, b])
    expect(fieldsFingerprintInput([{ ...a, x: 0.1 + 1e-12 }, b])).toBe(base)
    expect(fieldsFingerprintInput([{ ...a, x: 0.100001 }, b])).not.toBe(base)
    expect(fieldsFingerprintInput([a, { ...b, label: 'Company number' }])).not.toBe(base)
    expect(fieldsFingerprintInput([a, { ...b, value: 'GB123' }])).not.toBe(base)
    expect(fieldsFingerprintInput([a, { ...b, recipientKey: 'jo' }])).not.toBe(base)
    expect(fieldsFingerprintInput([a])).not.toBe(base)
  })
})

describe('signer colours', () => {
  it('has whole class strings for every colour, from tokens', () => {
    for (const colour of SIGNER_COLOURS) {
      const classes = SIGNER_COLOUR_CLASSES[colour]
      for (const value of Object.values(classes)) {
        expect(value).not.toMatch(/\$\{|#[0-9a-f]{3,6}\b|-(?:red|blue|green|gray|slate|zinc|amber|orange|sky)-\d/)
      }
    }
    expect(Object.keys(SIGNER_COLOUR_CLASSES).sort()).toEqual([...SIGNER_COLOURS].sort())
  })
})
