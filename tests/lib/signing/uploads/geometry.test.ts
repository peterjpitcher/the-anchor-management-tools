import { describe, expect, it } from 'vitest'
import {
  clampFraction,
  displayedSize,
  fractionToPdfRect,
  pdfPointToFraction,
  roundFraction,
} from '@/lib/signing/uploads/geometry'
import type { FractionRect, PageGeometry, PageRotation } from '@/lib/signing/uploads/types'

function page(
  rotation: PageRotation,
  cropBox: { x: number; y: number; width: number; height: number }
): PageGeometry {
  const size = displayedSize(cropBox, rotation)
  return { page: 1, cropBox, rotation, width: size.width, height: size.height }
}

const A4 = { x: 0, y: 0, width: 595.28, height: 841.89 }
const LETTER = { x: 0, y: 0, width: 612, height: 792 }
const LANDSCAPE = { x: 0, y: 0, width: 841.89, height: 595.28 }
// A crop box that does not start at the origin, on a page that is not A4.
const OFFSET = { x: 36, y: 20, width: 400, height: 600 }

const FIELD: FractionRect = { x: 0.1, y: 0.2, width: 0.3, height: 0.05 }

describe('displayedSize', () => {
  it('swaps width and height for a quarter turn only', () => {
    expect(displayedSize({ width: 100, height: 200 }, 0)).toEqual({ width: 100, height: 200 })
    expect(displayedSize({ width: 100, height: 200 }, 90)).toEqual({ width: 200, height: 100 })
    expect(displayedSize({ width: 100, height: 200 }, 180)).toEqual({ width: 100, height: 200 })
    expect(displayedSize({ width: 100, height: 200 }, 270)).toEqual({ width: 200, height: 100 })
  })
})

describe('fractionToPdfRect', () => {
  it('puts an unrotated field where PDF coordinates count from the bottom-left', () => {
    const rect = fractionToPdfRect(FIELD, page(0, A4))
    expect(rect.width).toBeCloseTo(0.3 * 595.28, 6)
    expect(rect.height).toBeCloseTo(0.05 * 841.89, 6)
    expect(rect.x).toBeCloseTo(0.1 * 595.28, 6)
    // Top edge is 20% down; the bottom-left corner is 25% down, so 75% up from the page bottom.
    expect(rect.y).toBeCloseTo(0.75 * 841.89, 6)
    expect(rect.rotate).toBe(0)
  })

  it('adds a non-zero crop origin on every rotation', () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      const shifted = fractionToPdfRect(FIELD, page(rotation, OFFSET))
      const atOrigin = fractionToPdfRect(FIELD, page(rotation, { ...OFFSET, x: 0, y: 0 }))
      expect(shifted.x - atOrigin.x).toBeCloseTo(36, 6)
      expect(shifted.y - atOrigin.y).toBeCloseTo(20, 6)
      expect(shifted.rotate).toBe(rotation)
    }
  })

  it('turns the page clockwise: the reader\'s bottom-left is a different corner of the crop box on each rotation', () => {
    // A field filling the whole displayed page: its bottom-left corner as the reader sees it.
    const whole: FractionRect = { x: 0, y: 0, width: 1, height: 1 }
    const cb = { x: 10, y: 5, width: 300, height: 500 }
    // R=0: reader's bottom-left is the crop box's bottom-left.
    expect(fractionToPdfRect(whole, page(0, cb))).toMatchObject({ x: 10, y: 5, width: 300, height: 500 })
    // R=90: turned clockwise, the crop box's bottom-right corner ends up at the reader's bottom-left.
    expect(fractionToPdfRect(whole, page(90, cb))).toMatchObject({ x: 10 + 300, y: 5, width: 500, height: 300 })
    // R=180: the reader's bottom-left is the crop box's top-right.
    expect(fractionToPdfRect(whole, page(180, cb))).toMatchObject({ x: 10 + 300, y: 5 + 500, width: 300, height: 500 })
    // R=270: the reader's bottom-left is the crop box's top-left.
    expect(fractionToPdfRect(whole, page(270, cb))).toMatchObject({ x: 10, y: 5 + 500, width: 500, height: 300 })
  })
})

describe('pdfPointToFraction', () => {
  it('round-trips the bottom-left corner of a field through every rotation, shape and crop origin', () => {
    for (const cropBox of [A4, LETTER, LANDSCAPE, OFFSET]) {
      for (const rotation of [0, 90, 180, 270] as const) {
        const geometry = page(rotation, cropBox)
        for (const rect of [FIELD, { x: 0, y: 0, width: 1, height: 1 }, { x: 0.7, y: 0.9, width: 0.3, height: 0.1 }]) {
          const pdf = fractionToPdfRect(rect, geometry)
          const back = pdfPointToFraction({ x: pdf.x, y: pdf.y }, geometry)
          expect(back.x).toBeCloseTo(rect.x, 9)
          expect(back.y).toBeCloseTo(rect.y + rect.height, 9)
        }
      }
    }
  })
})

describe('clampFraction', () => {
  const min = { width: 0.08, height: 0.03 }

  it('leaves a rectangle that already fits alone', () => {
    expect(clampFraction({ x: 0.1, y: 0.2, width: 0.3, height: 0.1 }, min)).toEqual({ x: 0.1, y: 0.2, width: 0.3, height: 0.1 })
  })

  it('moves a rectangle in from every edge', () => {
    expect(clampFraction({ x: -0.2, y: -0.2, width: 0.3, height: 0.1 }, min)).toEqual({ x: 0, y: 0, width: 0.3, height: 0.1 })
    expect(clampFraction({ x: 0.9, y: 0.95, width: 0.3, height: 0.1 }, min)).toEqual({ x: 0.7, y: 0.9, width: 0.3, height: 0.1 })
  })

  it('raises a rectangle to the minimum size and cuts one to the page', () => {
    expect(clampFraction({ x: 0.5, y: 0.5, width: 0.01, height: 0.001 }, min)).toMatchObject({ width: 0.08, height: 0.03 })
    expect(clampFraction({ x: 0.5, y: 0.5, width: 3, height: 2 }, min)).toEqual({ x: 0, y: 0, width: 1, height: 1 })
  })

  it('rounds to six places and never lets x + width pass 1 after rounding', () => {
    const clamped = clampFraction({ x: 0.30000000000000004, y: 0.1, width: 0.7000000000000001, height: 0.1 }, min)
    expect(clamped.x).toBe(0.3)
    expect(Math.round((clamped.x + clamped.width) * 1e6)).toBeLessThanOrEqual(1e6)
    expect(roundFraction(0.1234567891)).toBe(0.123457)
  })
})
