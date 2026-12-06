// @vitest-environment node
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import {
  BOX_PADDING_FRACTION,
  SIGNATURE_FONT_LINE_HEIGHT,
  SIGNATURE_HEIGHT_FRACTION,
  boxPadding,
  containImage,
  fitTextSize,
  fitTypedSignature,
} from '@/lib/signing/uploads/fit'
import { readSignatureFont } from '@/lib/signing/uploads/font'
import { stampFields } from '@/lib/signing/uploads/pdf-stamp'
import { expectedBox, makeFixturePdf, readMarks } from './pdf-probe'

describe('typed signature size', () => {
  it('takes about 75% of the box height when the name fits the width easily', () => {
    // 400 x 100 box, a name 3 units wide per unit of font size: height limits.
    const size = fitTypedSignature({ boxWidth: 400, boxHeight: 100, widthPerUnit: 3 })
    const padding = boxPadding(400, 100)
    expect(padding).toBeCloseTo(100 * BOX_PADDING_FRACTION)
    // The height share is 75, the padded line (90 / 1.25) is 72: the line must sit inside the padding.
    expect(size).toBeCloseTo(Math.min(100 * SIGNATURE_HEIGHT_FRACTION, (100 - padding * 2) / SIGNATURE_FONT_LINE_HEIGHT))
    expect(size).toBeGreaterThan(70)
  })

  it('shrinks only as far as the whole name needs to fit the width', () => {
    const wide = fitTypedSignature({ boxWidth: 200, boxHeight: 100, widthPerUnit: 8 })
    // (200 - 2 * 5) / 8 = 23.75
    expect(wide).toBeCloseTo(23.75, 5)
    expect(wide * 8).toBeLessThanOrEqual(200 - boxPadding(200, 100) * 2 + 1e-9)
  })

  it('is the same share of the box at any zoom', () => {
    const small = fitTypedSignature({ boxWidth: 100, boxHeight: 25, widthPerUnit: 4 })
    const large = fitTypedSignature({ boxWidth: 400, boxHeight: 100, widthPerUnit: 4 })
    expect(large / small).toBeCloseTo(4, 6)
  })

  it('never goes negative or non-finite for a degenerate box', () => {
    expect(fitTypedSignature({ boxWidth: 0, boxHeight: 50, widthPerUnit: 4 })).toBe(0)
    expect(Number.isFinite(fitTypedSignature({ boxWidth: 50, boxHeight: 50, widthPerUnit: 0 }))).toBe(true)
  })
})

describe('text size', () => {
  it('honours a floor and a ceiling', () => {
    const base = { boxWidth: 40, boxHeight: 30, widthPerUnit: 12, lineHeightPerUnit: 1.2, heightFraction: 0.5 }
    expect(fitTextSize({ ...base, minSize: 9 })).toBe(9)
    expect(fitTextSize({ ...base, boxWidth: 4000, maxSize: 14 })).toBe(14)
  })
})

describe('image fit', () => {
  it('keeps the shape and fills the box less the padding', () => {
    const wide = containImage({ boxWidth: 200, boxHeight: 80, imageWidth: 600, imageHeight: 100 })
    expect(wide.width).toBeCloseTo(200 - boxPadding(200, 80) * 2, 6)
    expect(wide.width / wide.height).toBeCloseTo(6, 6)
    const tall = containImage({ boxWidth: 200, boxHeight: 80, imageWidth: 100, imageHeight: 100 })
    expect(tall.height).toBeCloseTo(80 - boxPadding(200, 80) * 2, 6)
    expect(tall.width).toBeCloseTo(tall.height, 6)
  })

  it('scales a small image up to fill the box', () => {
    expect(containImage({ boxWidth: 200, boxHeight: 80, imageWidth: 10, imageHeight: 5 }).width).toBeGreaterThan(100)
  })
})

describe('the shared rules against the real font and the stamped PDF', () => {
  it('matches the line height of the signature font (the constant the page uses)', async () => {
    const document = await PDFDocument.create()
    document.registerFontkit(fontkit)
    const font = await document.embedFont(await readSignatureFont(), { subset: false })
    expect(font.heightAtSize(1, { descender: true })).toBeCloseTo(SIGNATURE_FONT_LINE_HEIGHT, 6)
  })

  it('stamps an image at the size the page preview computes', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    const field = { page: 1, x: 0.3, y: 0.7, width: 0.35, height: 0.08 }
    const sharp = (await import('sharp')).default
    const png = await sharp({ create: { width: 600, height: 100, channels: 4, background: { r: 10, g: 20, b: 120, alpha: 1 } } }).png().toBuffer()
    const stamped = await stampFields({ pdf, pages: geometry, stamps: [{ field, value: { kind: 'image', png } }] })
    const image = (await readMarks(stamped, 1)).find((mark) => mark.kind === 'image')
    const box = expectedBox(field, geometry[0])
    const boxWidth = box.x1 - box.x0
    const boxHeight = box.y1 - box.y0
    const wanted = containImage({ boxWidth, boxHeight, imageWidth: 600, imageHeight: 100 })
    expect(image).toBeDefined()
    expect((image?.box.x1 ?? 0) - (image?.box.x0 ?? 0)).toBeCloseTo(wanted.width, 1)
    expect((image?.box.y1 ?? 0) - (image?.box.y0 ?? 0)).toBeCloseTo(wanted.height, 1)
  })
})
