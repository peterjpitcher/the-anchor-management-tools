// @vitest-environment node
// The keyholder agreement document: every clause the spec asks for, no em dash, and each
// signature slot exactly once. Pure: nothing here reads the database or starts a browser.
import { describe, expect, it } from 'vitest'
import {
  KEYHOLDER_SLOT_COMPANY,
  KEYHOLDER_SLOT_WORKER,
  KEYHOLDER_SLOTS,
  generateKeyholderAgreementHTML,
  type KeyholderAgreementData,
} from '@/lib/signing/documents/keyholder-agreement'
import { findSignatureSlots } from '@/lib/signing/signature-slots'

const DATA: KeyholderAgreementData = {
  year: '2026',
  initials: 'SE',
  agreementDate: '11 December 2026',
  workerName: "Sam O'Brien",
  workerAddress: '1 High Street, Staines, TW18 1AA',
  managerName: 'Billy Summers',
  logoUrl: 'data:image/png;base64,T0o=',
}

const html = generateKeyholderAgreementHTML(DATA)
const text = html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/\s+/g, ' ')
const EM_DASH = String.fromCharCode(0x2014)

describe('keyholder agreement document', () => {
  it('carries the reference, the parties and the worker details', () => {
    expect(html).toContain('ANC/KHA/2026/SE')
    expect(text).toContain('Orange Jelly Limited')
    expect(text).toContain('company number 10537179')
    expect(text).toContain('Ruislip, Middlesex HA4 7AE')
    expect(text).toContain("Sam O'Brien")
    expect(text).toContain('1 High Street, Staines, TW18 1AA')
    expect(text).toContain('Manager issuing this agreement: Billy Summers')
  })

  it.each([
    'This agreement sits alongside your staff agreement.',
    'You can be a keyholder only if you are 18 or over',
    'paid working time under your staff agreement',
    'Billy Summers on 07956 315214',
    'Peter Pitcher on 07990 587315',
    'the duty manager on 01753 682707',
    'Tell us about it in writing within 24 hours',
    'You sign the register for each item when you receive it and when you hand it back',
    'no later than 2 working days after it ends',
    'within 24 hours of a manager asking',
    'if you have not worked a shift for 12 weeks',
    'We do not charge for our own staff time and we add no profit or penalty.',
    'where the item had reached the end of its working life',
    'By signing this agreement you agree that we may deduct any sum due under clause 7.2 from your wages, including your final pay. This applies only to losses that happen after you sign this agreement.',
    'let you appeal to a different manager where practicable. We pause the deduction while you challenge it.',
    'by another reasonable method, within the same legal limits.',
    'raise it with Billy Summers or Peter Pitcher in writing',
    'may be gross misconduct',
    'Clauses 5, 6 and 7 continue to apply after it ends.',
  ])('prints "%s"', (clause) => {
    expect(text).toContain(clause)
  })

  it('has all eight clauses, numbered across the sheets, and no per-incident cap or second consent form', () => {
    for (const heading of [
      'Becoming a keyholder',
      'What you may do',
      'Looking after keys, fobs, cards and codes',
      'If something goes wrong',
      'Key register',
      'Handing keys back',
      'Lost or unreturned items',
      'Ending this agreement',
    ]) {
      expect(html).toContain(heading)
    }
    expect(html).toContain('counter-reset:l1 3;')
    expect(html).toContain('counter-reset:l1 6;')
    expect(text).not.toMatch(/maximum|per incident|Deduction Consent|worker agreement/i)
  })

  it('refers to no clause of the staff agreement, only its own', () => {
    const references = [...text.matchAll(/clauses? (\d+(?:\.\d+)?)/gi)].map((match) => match[0])
    expect(references).toEqual(['clause 7.2', 'Clause 6', 'Clauses 5'])
  })

  it('never contains an em dash, and leaves no placeholder or marker behind', () => {
    expect(html.includes(EM_DASH)).toBe(false)
    expect(html).not.toMatch(/\[(PLACEHOLDER|PROPOSED|NEW|CHANGED)|undefined|NaN|Invalid Date/)
  })

  it('has each signature slot exactly once, and no initials boxes', () => {
    expect(KEYHOLDER_SLOTS).toEqual({ [KEYHOLDER_SLOT_COMPANY]: 'company', [KEYHOLDER_SLOT_WORKER]: 'worker' })
    expect(findSignatureSlots(html)).toEqual([KEYHOLDER_SLOT_COMPANY, KEYHOLDER_SLOT_WORKER])
    for (const slot of [KEYHOLDER_SLOT_COMPANY, KEYHOLDER_SLOT_WORKER]) {
      expect(html.split(`<!--signing-slot:${slot}-->`)).toHaveLength(2)
    }
    expect(html).not.toContain('init-box')
  })

  it('escapes what comes from the record', () => {
    const hostile = generateKeyholderAgreementHTML({ ...DATA, workerName: '<script>x</script>', workerAddress: 'A & B' })
    expect(hostile).not.toContain('<script>x')
    expect(hostile).toContain('A &amp; B')
  })
})
