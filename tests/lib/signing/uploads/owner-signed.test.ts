// @vitest-environment node
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { buildOwnerPreview, buildOwnerSignedPdf, type OwnerSignedInput } from '@/lib/signing/uploads/owner-signed'
import { newDraftField } from '@/lib/signing/uploads/fields'
import { formatUploadSignedDate } from '@/lib/signing/uploads/dates'
import { OWNER_RECIPIENT_KEY, type DraftField } from '@/lib/signing/uploads/types'
import { expectedBox, makeFixturePdf, marksOutside, marksTouching, readMarks } from './pdf-probe'

const SIGNER_KEY = '44444444-4444-4444-8444-444444444444'
// 23:30 UTC on a summer day is already the next day in London: the date is the London one.
const SIGNED_AT = new Date('2026-07-14T23:30:00Z')

async function png(): Promise<Buffer> {
  return sharp({ create: { width: 400, height: 120, channels: 4, background: { r: 0, g: 0, b: 90, alpha: 1 } } }).png().toBuffer()
}

function field(type: DraftField['type'], recipientKey: string, y: number, extra: Partial<DraftField> = {}): DraftField {
  return { ...newDraftField({ type, recipientKey, page: 1, x: 0.1, y, label: type === 'text' ? 'Job title' : null }), ...extra }
}

async function input(rotate: 0 | 90 | 270 = 0): Promise<OwnerSignedInput & { owned: DraftField[] }> {
  const { pdf, geometry } = await makeFixturePdf([{ rotate }])
  const owned = [
    field('signature', OWNER_RECIPIENT_KEY, 0.1),
    field('full_name', OWNER_RECIPIENT_KEY, 0.2),
    field('date_signed', OWNER_RECIPIENT_KEY, 0.3),
    field('text', OWNER_RECIPIENT_KEY, 0.4, { value: 'Director' }),
    field('checkbox', OWNER_RECIPIENT_KEY, 0.5, { value: 'true' }),
  ]
  return {
    original: pdf,
    pages: geometry,
    fields: [...owned, field('signature', SIGNER_KEY, 0.7), field('full_name', SIGNER_KEY, 0.8)],
    owner: { typedName: 'Peter Pitcher' },
    signedAt: SIGNED_AT,
    signatureImage: await png(),
    owned,
  }
}

describe.each([0, 90, 270] as const)('buildOwnerSignedPdf on a page rotated %i', (rotate) => {
  it('draws every owner field in its own box and nothing in the signers', async () => {
    const built = await input(rotate)
    const out = await buildOwnerSignedPdf(built)
    const marks = await readMarks(out, 1)

    for (const owned of built.owned) {
      const box = expectedBox(owned, built.pages[0])
      const inside = marksTouching(marks, box)
      expect(inside.length, `${owned.type} drawn`).toBeGreaterThan(0)
      expect(marksOutside(inside, box)).toEqual([])
    }
    for (const signer of built.fields.filter((f) => f.recipientKey === SIGNER_KEY)) {
      expect(marksTouching(marks, expectedBox(signer, built.pages[0]))).toEqual([])
    }
    const words = marks.filter((m) => m.kind === 'text').map((m) => m.text)
    expect(words).toEqual(expect.arrayContaining(['Peter Pitcher', 'Director']))
  })

  it('stamps the London date of the signing instant', async () => {
    const built = await input(rotate)
    const out = await buildOwnerSignedPdf(built)
    const marks = await readMarks(out, 1)
    expect(formatUploadSignedDate(SIGNED_AT)).toBe('15 Jul 2026')
    expect(marks.map((m) => m.text)).toContain('15 Jul 2026')
  })
})

describe('buildOwnerSignedPdf refuses to produce a copy that looks unsigned', () => {
  it('needs the saved signature image when he has a signature field', async () => {
    const built = await input()
    await expect(buildOwnerSignedPdf({ ...built, signatureImage: null })).rejects.toThrow(/signature image/)
  })

  it('needs his typed name', async () => {
    const built = await input()
    await expect(buildOwnerSignedPdf({ ...built, owner: { typedName: '  ' } })).rejects.toThrow(/typed name/)
  })

  it('refuses a required text field with no value, and leaves an optional one blank', async () => {
    const built = await input()
    const emptyText = (required: boolean): DraftField[] =>
      built.fields.map((f) => (f.type === 'text' ? { ...f, value: '', required } : f))
    await expect(buildOwnerSignedPdf({ ...built, fields: emptyText(true) })).rejects.toThrow(/required text/)
    const out = await buildOwnerSignedPdf({ ...built, fields: emptyText(false) })
    const textField = built.owned.find((f) => f.type === 'text')!
    expect(marksTouching(await readMarks(out, 1), expectedBox(textField, built.pages[0]))).toEqual([])
  })

  it('does not modify the original bytes it was given', async () => {
    const built = await input()
    const before = Buffer.from(built.original)
    await buildOwnerSignedPdf(built)
    expect(built.original.equals(before)).toBe(true)
  })
})

describe('buildOwnerPreview', () => {
  it('shows the owner stamps and outlines the signers boxes without filling them', async () => {
    const built = await input(90)
    const out = await buildOwnerPreview(built)
    const marks = await readMarks(out, 1)
    for (const signer of built.fields.filter((f) => f.recipientKey === SIGNER_KEY)) {
      const box = expectedBox(signer, built.pages[0])
      const touching = marksTouching(marks, box)
      expect(touching.length).toBeGreaterThan(0)
      expect(touching.every((m) => m.kind === 'path')).toBe(true)
    }
    expect(marks.filter((m) => m.kind === 'text').map((m) => m.text)).toContain('Peter Pitcher')
  })
})
