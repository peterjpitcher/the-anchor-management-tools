import { describe, expect, it } from 'vitest'
import { MIN_FIELD_SIZE, DEFAULT_FIELD_SIZE } from '@/lib/signing/uploads/fields'
import { displayedSize, fractionToPdfRect, pdfPointToFraction } from '@/lib/signing/uploads/geometry'
import type { DraftRecipient, PageGeometry, PageRotation } from '@/lib/signing/uploads/types'
import {
  fieldAccessibleName,
  fieldShortLabel,
  moveRect,
  nudgeRect,
  pageHeightForWidth,
  placementRect,
  pointToFraction,
  resizeRect,
  signerColourFor,
} from '@/components/features/signing/uploaded/canvas-math'

const SIZE = { width: 1000, height: 2000 }
const SIG = { x: 0.2, y: 0.2, width: 0.25, height: 0.06 }

function recipient(key: string, order: number, name = key): DraftRecipient {
  return { key, name, email: `${key}@example.com`, role: 'client', signingForCompany: false, companyName: null, order }
}

function geometry(width: number, height: number, rotation: PageRotation): PageGeometry {
  const cropBox = { x: 0, y: 0, width, height }
  const shown = displayedSize(cropBox, rotation)
  return { page: 1, cropBox, rotation, width: shown.width, height: shown.height }
}

describe('pageHeightForWidth: the box keeps the displayed aspect ratio', () => {
  it('A4 portrait', () => {
    expect(pageHeightForWidth({ width: 595.28, height: 841.89 }, 800)).toBe(1131)
  })
  it('landscape and US Letter', () => {
    expect(pageHeightForWidth({ width: 841.89, height: 595.28 }, 800)).toBe(566)
    expect(pageHeightForWidth({ width: 612, height: 792 }, 612)).toBe(792)
  })
  it('a page stored as portrait but rotated 90 degrees is landscape in the box', () => {
    const rotated = geometry(595.28, 841.89, 90)
    expect(rotated.width).toBeCloseTo(841.89)
    expect(pageHeightForWidth(rotated, 800)).toBe(566)
  })
  it('gives 0 for a page or width with no size, never NaN or Infinity', () => {
    expect(pageHeightForWidth({ width: 0, height: 100 }, 800)).toBe(0)
    expect(pageHeightForWidth({ width: 100, height: 100 }, 0)).toBe(0)
  })
})

describe('pointToFraction', () => {
  const box = { left: 100, top: 50, width: 400, height: 800 }
  it('converts a screen point to a fraction from the top-left of the page', () => {
    expect(pointToFraction({ x: 300, y: 450 }, box)).toEqual({ x: 0.5, y: 0.5 })
  })
  it('keeps a point outside the page inside it', () => {
    expect(pointToFraction({ x: 0, y: 9999 }, box)).toEqual({ x: 0, y: 1 })
  })
  it('gives the corner for a box with no size', () => {
    expect(pointToFraction({ x: 5, y: 5 }, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 })
  })
  it('is the same fraction at any zoom', () => {
    const half = pointToFraction({ x: 250, y: 250 }, { left: 0, top: 0, width: 500, height: 500 })
    const double = pointToFraction({ x: 1000, y: 1000 }, { left: 0, top: 0, width: 2000, height: 2000 })
    expect(half).toEqual(double)
  })
})

describe('placementRect', () => {
  it('centres the default size on the click', () => {
    const rect = placementRect('signature', { x: 0.5, y: 0.5 })
    expect(rect.width).toBe(DEFAULT_FIELD_SIZE.signature.width)
    expect(rect.x + rect.width / 2).toBeCloseTo(0.5, 5)
    expect(rect.y + rect.height / 2).toBeCloseTo(0.5, 5)
  })
  it('pulls a click on the right and bottom edges back inside the page', () => {
    const rect = placementRect('signature', { x: 1, y: 1 })
    expect(rect.x + rect.width).toBeLessThanOrEqual(1)
    expect(rect.y + rect.height).toBeLessThanOrEqual(1)
  })
  it('pulls a click on the top-left corner inside the page', () => {
    const rect = placementRect('text', { x: 0, y: 0 })
    expect(rect.x).toBe(0)
    expect(rect.y).toBe(0)
  })
})

describe('moveRect', () => {
  it('moves by a pixel distance as a fraction of the page', () => {
    const moved = moveRect(SIG, { dx: 100, dy: 200 }, SIZE, 'signature')
    expect(moved.x).toBeCloseTo(0.3, 6)
    expect(moved.y).toBeCloseTo(0.3, 6)
    expect(moved.width).toBe(SIG.width)
  })
  it('stops at every edge of the page', () => {
    expect(moveRect(SIG, { dx: -99999, dy: -99999 }, SIZE, 'signature')).toMatchObject({ x: 0, y: 0 })
    const far = moveRect(SIG, { dx: 99999, dy: 99999 }, SIZE, 'signature')
    expect(far.x + far.width).toBeCloseTo(1, 6)
    expect(far.y + far.height).toBeCloseTo(1, 6)
  })
  it('does not produce NaN when the page has no size yet', () => {
    const rect = moveRect(SIG, { dx: 10, dy: 10 }, { width: 0, height: 0 }, 'signature')
    expect(Object.values(rect).every(Number.isFinite)).toBe(true)
  })
})

describe('resizeRect', () => {
  it('the east handle widens and leaves the left edge alone', () => {
    const rect = resizeRect(SIG, 'e', { dx: 100, dy: 999 }, SIZE, 'signature')
    expect(rect.x).toBe(SIG.x)
    expect(rect.width).toBeCloseTo(0.35, 6)
    expect(rect.height).toBe(SIG.height)
  })
  it('the north-west handle moves the top-left corner and leaves the bottom-right corner', () => {
    const rect = resizeRect(SIG, 'nw', { dx: -100, dy: -200 }, SIZE, 'signature')
    expect(rect.x).toBeCloseTo(0.1, 6)
    expect(rect.y).toBeCloseTo(0.1, 6)
    expect(rect.x + rect.width).toBeCloseTo(0.45, 6)
    expect(rect.y + rect.height).toBeCloseTo(0.26, 6)
  })
  it('stops at the minimum size instead of turning inside out', () => {
    const rect = resizeRect(SIG, 'e', { dx: -99999, dy: 0 }, SIZE, 'signature')
    expect(rect.width).toBe(MIN_FIELD_SIZE.signature.width)
    expect(rect.x).toBe(SIG.x)
    const west = resizeRect(SIG, 'w', { dx: 99999, dy: 0 }, SIZE, 'signature')
    expect(west.width).toBe(MIN_FIELD_SIZE.signature.width)
    expect(west.x + west.width).toBeCloseTo(0.45, 6)
  })
  it('stops at the page edge', () => {
    const rect = resizeRect(SIG, 'se', { dx: 99999, dy: 99999 }, SIZE, 'signature')
    expect(rect.x + rect.width).toBeCloseTo(1, 6)
    expect(rect.y + rect.height).toBeCloseTo(1, 6)
    const nw = resizeRect(SIG, 'nw', { dx: -99999, dy: -99999 }, SIZE, 'signature')
    expect(nw.x).toBe(0)
    expect(nw.y).toBe(0)
  })
  it('uses the minimum of the field type: a tick box can be much smaller than a signature', () => {
    const rect = resizeRect({ x: 0.1, y: 0.1, width: 0.025, height: 0.02 }, 'se', { dx: -99999, dy: -99999 }, SIZE, 'checkbox')
    expect(rect.width).toBe(MIN_FIELD_SIZE.checkbox.width)
    expect(rect.height).toBe(MIN_FIELD_SIZE.checkbox.height)
  })
})

describe('nudgeRect', () => {
  it('moves one pixel, as a fraction of the page at this zoom', () => {
    expect(nudgeRect(SIG, 'ArrowRight', { large: false, resize: false }, SIZE, 'signature').x).toBeCloseTo(0.201, 6)
    expect(nudgeRect(SIG, 'ArrowDown', { large: false, resize: false }, SIZE, 'signature').y).toBeCloseTo(0.2005, 6)
  })
  it('moves ten pixels with Shift and looks the same on screen at another zoom', () => {
    const small = nudgeRect(SIG, 'ArrowLeft', { large: true, resize: false }, { width: 500, height: 1000 }, 'signature')
    expect(small.x).toBeCloseTo(0.18, 6)
    const big = nudgeRect(SIG, 'ArrowLeft', { large: true, resize: false }, { width: 2000, height: 4000 }, 'signature')
    expect(big.x).toBeCloseTo(0.195, 6)
  })
  it('resizes from the bottom-right corner when asked', () => {
    const rect = nudgeRect(SIG, 'ArrowRight', { large: true, resize: true }, SIZE, 'signature')
    expect(rect.x).toBe(SIG.x)
    expect(rect.width).toBeCloseTo(0.26, 6)
  })
  it('cannot leave the page', () => {
    const rect = nudgeRect({ ...SIG, x: 0 }, 'ArrowLeft', { large: true, resize: false }, SIZE, 'signature')
    expect(rect.x).toBe(0)
  })
})

describe('rotated, landscape and non-A4 pages: fractions stay the reader view', () => {
  // The canvas works in the DISPLAYED page. The same fraction must name the same spot whatever the
  // rotation, which the server maths in geometry.ts turns into a PDF point and back.
  const rotations: PageRotation[] = [0, 90, 180, 270]
  const pages: Array<[string, number, number]> = [
    ['A4', 595.28, 841.89],
    ['A4 landscape', 841.89, 595.28],
    ['US Letter', 612, 792],
  ]
  for (const [name, w, h] of pages) {
    for (const rotation of rotations) {
      it(`${name} rotated ${rotation}: a placed field round-trips through the PDF point`, () => {
        const page = geometry(w, h, rotation)
        const rect = placementRect('signature', { x: 0.3, y: 0.7 })
        const pdf = fractionToPdfRect(rect, page)
        // The bottom-left corner of the field, as the reader sees it, back to a fraction.
        const back = pdfPointToFraction({ x: pdf.x, y: pdf.y }, page)
        expect(back.x).toBeCloseTo(rect.x, 5)
        expect(back.y).toBeCloseTo(rect.y + rect.height, 5)
        expect(pageHeightForWidth(page, 800)).toBe(Math.round((800 * page.height) / page.width))
      })
    }
  }
})

describe('signer colours', () => {
  const people = [recipient('a', 1), recipient('b', 2), recipient('c', 3), recipient('d', 4), recipient('e', 5), recipient('f', 6)]
  it('the owner is neutral', () => {
    expect(signerColourFor('owner', people)).toBe('neutral')
  })
  it('outside signers take their colours in list order', () => {
    expect(people.map((p) => signerColourFor(p.key, people))).toEqual(['info', 'success', 'warning', 'primary', 'danger', 'info'])
  })
  it('goes by the order number, not the position in the array', () => {
    expect(signerColourFor('a', [recipient('b', 2), recipient('a', 1)])).toBe('info')
  })
  it('a removed signer is neutral', () => {
    expect(signerColourFor('gone', people)).toBe('neutral')
  })
})

describe('names', () => {
  const people = [recipient('a', 1, 'Sam')]
  it('names a field by type, person and page', () => {
    expect(fieldAccessibleName({ type: 'signature', label: null, recipientKey: 'a', page: 2 }, people)).toBe('Signature for Sam, page 2')
    expect(fieldAccessibleName({ type: 'text', label: 'VAT number', recipientKey: 'owner', page: 1 }, people)).toBe('VAT number for you, page 1')
    expect(fieldAccessibleName({ type: 'checkbox', label: null, recipientKey: 'gone', page: 1 }, people)).toBe('Tick box for a removed signer, page 1')
  })
  it('a text field with no label still has a short label', () => {
    expect(fieldShortLabel({ type: 'text', label: '  ' })).toBe('Text')
  })
})
