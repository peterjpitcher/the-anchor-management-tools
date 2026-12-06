import { describe, expect, it } from 'vitest'
import {
  addRecipient,
  describeFieldsFor,
  fieldsReducer,
  removeRecipient,
  renumberRecipients,
  signerColourName,
  updateRecipient,
  validateRecipients,
} from '@/components/features/signing/uploaded/wizard/wizard-state'
import { field, recipient } from './fixtures'

describe('fieldsReducer', () => {
  it('adds a field once', () => {
    const f = field('f1')
    const added = fieldsReducer([], { type: 'add', field: f })
    expect(added).toEqual([f])
    expect(fieldsReducer(added, { type: 'add', field: f })).toBe(added)
  })

  it('moves and resizes inside the page and keeps the minimum size', () => {
    const f = field('f1')
    const moved = fieldsReducer([f], { type: 'change', field: { ...f, x: 0.9, y: 0.99, width: 0.5, height: 0.001 } })
    const next = moved[0]
    expect(next.x + next.width).toBeLessThanOrEqual(1)
    expect(next.y + next.height).toBeLessThanOrEqual(1)
    expect(next.height).toBeGreaterThanOrEqual(0.03)
  })

  it('ignores a change for a field that is not there and a change that moves nothing', () => {
    const list = [field('f1')]
    expect(fieldsReducer(list, { type: 'change', field: field('other') })).toBe(list)
    expect(fieldsReducer(list, { type: 'change', field: list[0] })).toBe(list)
  })

  it('deletes', () => {
    const list = [field('f1'), field('f2')]
    expect(fieldsReducer(list, { type: 'delete', id: 'f1' }).map((f) => f.id)).toEqual(['f2'])
    expect(fieldsReducer(list, { type: 'delete', id: 'nope' })).toBe(list)
  })

  it('relabels text fields only', () => {
    const text = field('t', { type: 'text', label: 'VAT number', required: false })
    const sig = field('s')
    expect(fieldsReducer([text, sig], { type: 'relabel', id: 't', label: 'Company name' })[0].label).toBe('Company name')
    const unchanged = [sig]
    expect(fieldsReducer(unchanged, { type: 'relabel', id: 's', label: 'x' })).toBe(unchanged)
  })

  it('reassigns a field to another person', () => {
    expect(fieldsReducer([field('f1')], { type: 'reassign', id: 'f1', recipientKey: 'b' })[0].recipientKey).toBe('b')
  })

  it('never switches a signature to optional', () => {
    const list = [field('s'), field('t', { type: 'text', label: 'x', required: false })]
    expect(fieldsReducer(list, { type: 'setRequired', id: 's', required: false })).toBe(list)
    expect(fieldsReducer(list, { type: 'setRequired', id: 't', required: true })[1].required).toBe(true)
  })

  it('drops the fields of a removed person', () => {
    const list = [field('f1', { recipientKey: 'a' }), field('f2', { recipientKey: 'b' })]
    expect(fieldsReducer(list, { type: 'dropRecipient', recipientKey: 'a' }).map((f) => f.id)).toEqual(['f2'])
  })

  it('drops fields on pages that no longer exist', () => {
    const list = [field('f1', { page: 1 }), field('f2', { page: 3 })]
    expect(fieldsReducer(list, { type: 'dropPagesAfter', pageCount: 2 }).map((f) => f.id)).toEqual(['f1'])
    expect(fieldsReducer([list[0]], { type: 'dropPagesAfter', pageCount: 2 })).toHaveLength(1)
  })
})

describe('people', () => {
  it('adds up to six and numbers them', () => {
    let list = [] as ReturnType<typeof addRecipient>
    for (let i = 0; i < 9; i += 1) list = addRecipient(list)
    expect(list).toHaveLength(6)
    expect(list.map((r) => r.order)).toEqual([1, 2, 3, 4, 5, 6])
    expect(list[0].signingForCompany).toBe(false)
  })

  it('removes a person with their fields and renumbers', () => {
    const people = [recipient('a', { order: 1 }), recipient('b', { order: 2 })]
    const result = removeRecipient(people, [field('f1', { recipientKey: 'a' }), field('f2', { recipientKey: 'b' })], 'a')
    expect(result.recipients.map((r) => [r.key, r.order])).toEqual([['b', 1]])
    expect(result.fields.map((f) => f.id)).toEqual(['f2'])
    expect(renumberRecipients(result.recipients)).toBe(result.recipients)
  })

  it('clears the company name when someone signs as a private individual', () => {
    const people = [recipient('a', { signingForCompany: true, companyName: 'Acme' })]
    expect(updateRecipient(people, 'a', { signingForCompany: false })[0].companyName).toBeNull()
  })

  it('validates names, emails, duplicates and company names', () => {
    const errors = validateRecipients([
      recipient('a', { name: ' ', email: 'nope' }),
      recipient('b', { email: 'same@example.com' }),
      recipient('c', { email: 'SAME@example.com', signingForCompany: true, companyName: ' ' }),
    ])
    expect(errors.a?.name).toBeTruthy()
    expect(errors.a?.email).toMatch(/does not look like/)
    expect(errors.b).toBeUndefined()
    expect(errors.c?.email).toMatch(/already uses/)
    expect(errors.c?.companyName).toBeTruthy()
  })
})

describe('describing and colouring', () => {
  it('says what a person has and what is missing', () => {
    const list = [field('s', { recipientKey: 'a' }), field('n', { recipientKey: 'a', type: 'full_name' })]
    expect(describeFieldsFor(list, 'a')).toBe('1 signature, 1 name, no date field')
    expect(describeFieldsFor(list, 'b')).toBe('no signature field, no date field')
  })

  it('gives each signer a colour name in order and the owner neutral', () => {
    const people = [recipient('a'), recipient('b')]
    expect(signerColourName(people, 'owner')).toBe('neutral')
    expect(signerColourName(people, 'a')).toBe('info')
    expect(signerColourName(people, 'b')).toBe('success')
    expect(signerColourName(people, 'gone')).toBe('neutral')
  })
})
