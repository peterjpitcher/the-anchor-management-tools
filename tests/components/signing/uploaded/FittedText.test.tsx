import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FittedImage, FittedText } from '@/components/features/signing/uploaded/FittedText'
import { TypedSignaturePreview } from '@/components/features/signing/uploaded/TypedSignaturePreview'
import { boxPadding, fitTypedSignature } from '@/lib/signing/uploads/fit'

/** jsdom draws nothing: give every box a size, and the ruler (set at 100px) a width of 400 (4 per unit of font size). */
let boxWidth = 200
let boxHeight = 100
const proto = HTMLElement.prototype
const original = {
  clientWidth: Object.getOwnPropertyDescriptor(proto, 'clientWidth'),
  clientHeight: Object.getOwnPropertyDescriptor(proto, 'clientHeight'),
  rect: proto.getBoundingClientRect,
}

beforeEach(() => {
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => boxWidth })
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => boxHeight })
  proto.getBoundingClientRect = function (this: HTMLElement) {
    const width = this.hasAttribute('data-text') ? 400 : 0
    return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 0, width, height: 0, toJSON: () => ({}) }
  }
})

afterEach(() => {
  if (original.clientWidth) Object.defineProperty(proto, 'clientWidth', original.clientWidth)
  if (original.clientHeight) Object.defineProperty(proto, 'clientHeight', original.clientHeight)
  proto.getBoundingClientRect = original.rect
})

describe('FittedText', () => {
  it('shrinks a long text until all of it fits the width, and never below the floor unless told 0', () => {
    boxWidth = 40
    boxHeight = 40
    render(<FittedText text="Long value" testId="t" heightFraction={0.5} maxSize={14} lineHeight={1.2} />)
    // (40 - 2 * 2) / 4 per unit = 9
    expect(screen.getByTestId('t').style.fontSize).toBe('9px')
  })

  it('stops at the floor and lets the ellipsis do the rest', () => {
    boxWidth = 40
    boxHeight = 40
    render(<FittedText text="Long value" testId="t" heightFraction={0.5} maxSize={14} minSize={12} lineHeight={1.2} />)
    const text = screen.getByTestId('t')
    expect(text.style.fontSize).toBe('12px')
    expect(text.className).toContain('text-ellipsis')
  })

  it('with no floor, fixed words keep shrinking until all of them fit (a date on a phone)', () => {
    boxWidth = 47
    boxHeight = 40
    render(<FittedText text="04 Dec 2026" testId="t" heightFraction={0.5} maxSize={14} minSize={0} lineHeight={1.2} />)
    // (47 - 2 * 2) / 4 per unit = 10.75, and a 30px box gives 4.5: never held at a 9px floor.
    expect(Number(screen.getByTestId('t').style.fontSize.replace('px', ''))).toBeCloseTo(10.75, 2)
    boxWidth = 20
    const { getAllByTestId } = render(<FittedText text="04 Dec 2026" testId="u" heightFraction={0.5} maxSize={14} minSize={0} lineHeight={1.2} />)
    expect(Number(getAllByTestId('u')[0].style.fontSize.replace('px', ''))).toBeLessThan(9)
  })

  it('does not draw the measuring text into the page text', () => {
    render(<FittedText text="04 Dec 2026" testId="t" heightFraction={0.5} lineHeight={1.2} />)
    expect(screen.getAllByText('04 Dec 2026')).toHaveLength(1)
  })
})

describe('TypedSignaturePreview fitted to its box', () => {
  it('uses the size the stamped PDF will use for the same box', () => {
    boxWidth = 200
    boxHeight = 100
    render(<TypedSignaturePreview name="Peter Pitcher" fitToBox />)
    const size = fitTypedSignature({ boxWidth: 200, boxHeight: 100, widthPerUnit: 4 })
    expect(screen.getByTestId('typed-signature').style.fontSize).toBe(`${size}px`)
    expect(screen.getByTestId('typed-signature').className).toContain('font-signing')
    // A signature is never cut with an ellipsis: it only shrinks.
    expect(screen.getByTestId('typed-signature').className).not.toContain('text-ellipsis')
  })

  it('is as large as the height allows when the name is short', () => {
    boxWidth = 600
    boxHeight = 80
    render(<TypedSignaturePreview name="Al" fitToBox />)
    const size = Number(screen.getByTestId('typed-signature').style.fontSize.replace('px', ''))
    expect(size).toBeGreaterThan(80 * 0.65)
  })
})

describe('FittedImage', () => {
  it('leaves the same padding the stamp leaves', () => {
    boxWidth = 200
    boxHeight = 80
    const { container } = render(<FittedImage src="data:image/png;base64,AAAA" alt="" />)
    expect(container.querySelector('img')?.style.padding).toBe(`${boxPadding(200, 80)}px`)
  })
})
