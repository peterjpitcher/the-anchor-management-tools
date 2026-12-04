import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SignaturePad,
  exportStrokesToPng,
  isDrawnEnough,
  strokesBounds,
} from '@/components/features/signing/uploaded/SignaturePad'
import type { ChromeButtonProps } from '@/components/features/signing/uploaded/signing-chrome'

function TestButton({ children, onClick, disabled }: ChromeButtonProps): React.JSX.Element {
  return (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  )
}

const PNG = 'data:image/png;base64,iVBORw0KGgo='
const context = {
  clearRect: vi.fn(),
  beginPath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  stroke: vi.fn(),
  arc: vi.fn(),
  fill: vi.fn(),
  strokeStyle: '',
  fillStyle: '',
  lineWidth: 0,
  lineCap: '',
  lineJoin: '',
}
let toDataURL: ReturnType<typeof vi.fn>
let exportedSize: { width: number; height: number } | null

beforeAll(() => {
  // jsdom has no PointerEvent: a mouse event carries the same coordinates.
  if (typeof window.PointerEvent === 'undefined') {
    class PointerEventShim extends MouseEvent {
      pointerId: number
      constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
        super(type, init)
        this.pointerId = init.pointerId ?? 1
      }
    }
    // @ts-expect-error a minimal stand-in for the test environment
    window.PointerEvent = PointerEventShim
  }
})

beforeEach(() => {
  exportedSize = null
  toDataURL = vi.fn(function (this: HTMLCanvasElement) {
    exportedSize = { width: this.width, height: this.height }
    return PNG
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(toDataURL as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderPad(onUse = vi.fn()) {
  render(
    <SignaturePad
      Button={TestButton}
      classes={{ pad: 'pad', ink: 'ink' }}
      onUse={onUse}
      labels={{ clear: 'Clear', undo: 'Undo', use: 'Use this signature' }}
    />
  )
  return { onUse, canvas: screen.getByRole('img', { name: /drawing area/i }) }
}

function drawStroke(canvas: HTMLElement, points: Array<[number, number]>): void {
  const [first, ...rest] = points
  fireEvent.pointerDown(canvas, { clientX: first[0], clientY: first[1], pointerId: 1 })
  for (const [x, y] of rest) fireEvent.pointerMove(canvas, { clientX: x, clientY: y, pointerId: 1 })
  const last = points[points.length - 1]
  fireEvent.pointerUp(canvas, { clientX: last[0], clientY: last[1], pointerId: 1 })
}

describe('SignaturePad', () => {
  it('stops the page scrolling while someone draws', () => {
    const { canvas } = renderPad()
    expect(canvas.className).toContain('touch-none')
    expect(canvas.style.touchAction).toBe('none')
    // fireEvent returns false when the handler called preventDefault.
    expect(fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, pointerId: 1 })).toBe(false)
    expect(fireEvent.pointerMove(canvas, { clientX: 9, clientY: 9, pointerId: 1 })).toBe(false)
  })

  it('draws with pointer events and exports a PNG when confirmed', () => {
    const { canvas, onUse } = renderPad()
    drawStroke(canvas, [[10, 10], [40, 30], [80, 20], [120, 50]])
    expect(context.lineTo).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Use this signature' }))
    expect(onUse).toHaveBeenCalledWith(PNG)
  })

  it('exports a trimmed picture inside the signature image limits', () => {
    const { canvas } = renderPad()
    drawStroke(canvas, [[300, 300], [5000, 900]])
    fireEvent.click(screen.getByRole('button', { name: 'Use this signature' }))
    expect(exportedSize).not.toBeNull()
    expect(exportedSize!.width).toBeLessThanOrEqual(1200)
    expect(exportedSize!.height).toBeLessThanOrEqual(400)
  })

  it('cannot be used while empty', () => {
    const { onUse } = renderPad()
    const use = screen.getByRole('button', { name: 'Use this signature' })
    expect(use).toBeDisabled()
    fireEvent.click(use)
    expect(onUse).not.toHaveBeenCalled()
  })

  it('does not take a dot or a tap as a signature', () => {
    const { canvas, onUse } = renderPad()
    drawStroke(canvas, [[10, 10], [12, 11]])
    expect(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled()
    expect(onUse).not.toHaveBeenCalled()
  })

  it('clears the drawing', () => {
    const { canvas } = renderPad()
    drawStroke(canvas, [[10, 10], [100, 40]])
    expect(screen.getByRole('button', { name: 'Use this signature' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled()
  })

  it('undoes the last stroke only', () => {
    const { canvas } = renderPad()
    drawStroke(canvas, [[10, 10], [100, 40]])
    drawStroke(canvas, [[10, 60], [20, 62]])
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    // The first stroke is still there and is enough on its own.
    expect(screen.getByRole('button', { name: 'Use this signature' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByRole('button', { name: 'Use this signature' })).toBeDisabled()
  })

  it('says so when the browser cannot make the picture, and sends nothing', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:,')
    const { canvas, onUse } = renderPad()
    drawStroke(canvas, [[10, 10], [100, 40]])
    fireEvent.click(screen.getByRole('button', { name: 'Use this signature' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/could not make a picture/i)
    expect(onUse).not.toHaveBeenCalled()
  })
})

describe('the drawing helpers', () => {
  it('refuses to export an empty drawing', () => {
    expect(exportStrokesToPng([], 'black')).toBeNull()
    expect(strokesBounds([])).toBeNull()
    expect(isDrawnEnough([])).toBe(false)
  })

  it('measures the ink', () => {
    expect(strokesBounds([[{ x: 4, y: 9 }, { x: 40, y: 2 }], [{ x: 7, y: 30 }]])).toEqual({ minX: 4, minY: 2, maxX: 40, maxY: 30 })
  })
})
