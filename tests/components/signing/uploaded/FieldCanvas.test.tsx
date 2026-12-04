import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { FieldCanvas, type FieldCanvasProps } from '@/components/features/signing/uploaded/FieldCanvas'
import { MIN_FIELD_SIZE } from '@/lib/signing/uploads/fields'
import type { DraftField, DraftRecipient } from '@/lib/signing/uploads/types'

// A page drawn 1000 by 2000 pixels, standing in for a real rendered PDF page (jsdom cannot draw one).
const PAGE = { width: 1000, height: 2000 }

beforeAll(() => {
  // jsdom has no PointerEvent, and React reads clientX and pointerId from the native event.
  class TestPointerEvent extends MouseEvent {
    pointerId: number
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 1
    }
  }
  Object.defineProperty(window, 'PointerEvent', { value: TestPointerEvent, configurable: true })
})

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, right: PAGE.width, bottom: PAGE.height, x: 0, y: 0, width: PAGE.width, height: PAGE.height, toJSON: () => ({}),
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const sam: DraftRecipient = { key: 'sam', name: 'Sam', email: 'sam@example.com', role: 'client', signingForCompany: false, companyName: null, order: 1 }
const pat: DraftRecipient = { key: 'pat', name: 'Pat', email: 'pat@example.com', role: 'client', signingForCompany: false, companyName: null, order: 2 }

function field(overrides: Partial<DraftField> = {}): DraftField {
  return {
    id: 'f1', recipientKey: 'sam', type: 'signature', label: null, required: true, page: 2,
    x: 0.2, y: 0.2, width: 0.25, height: 0.06, value: null, ...overrides,
  }
}

function setup(props: Partial<FieldCanvasProps> = {}) {
  const handlers = { onPlace: vi.fn(), onChange: vi.fn(), onSelect: vi.fn(), onDelete: vi.fn() }
  const view = render(
    <FieldCanvas
      pageSize={PAGE}
      page={2}
      fields={[field()]}
      recipients={[sam, pat]}
      selectedId={null}
      tool={null}
      {...handlers}
      {...props}
    />
  )
  return { ...handlers, ...view, layer: screen.getByTestId('field-canvas-2') }
}

const last = <T,>(mock: ReturnType<typeof vi.fn>): T => mock.mock.calls[mock.mock.calls.length - 1][0] as T

describe('placing a field', () => {
  it('places the chosen tool centred on the click, at the default size', () => {
    const { layer, onPlace } = setup({ tool: { type: 'signature', recipientKey: 'pat' }, fields: [] })
    fireEvent.click(layer, { clientX: 500, clientY: 1000 })
    expect(onPlace).toHaveBeenCalledTimes(1)
    const placed = last<DraftField>(onPlace)
    expect(placed).toMatchObject({ type: 'signature', recipientKey: 'pat', page: 2, required: true, width: 0.25, height: 0.06 })
    expect(placed.x).toBeCloseTo(0.375, 5)
    expect(placed.y).toBeCloseTo(0.47, 5)
    expect(placed.id).toBeTruthy()
  })

  it('keeps a field placed at the bottom-right corner inside the page', () => {
    const { layer, onPlace } = setup({ tool: { type: 'signature', recipientKey: 'sam' }, fields: [] })
    fireEvent.click(layer, { clientX: 1000, clientY: 2000 })
    const placed = last<DraftField>(onPlace)
    expect(placed.x + placed.width).toBeLessThanOrEqual(1)
    expect(placed.y + placed.height).toBeLessThanOrEqual(1)
  })

  it('keeps a field placed at the top-left corner inside the page', () => {
    const { layer, onPlace } = setup({ tool: { type: 'full_name', recipientKey: 'sam' }, fields: [] })
    fireEvent.click(layer, { clientX: 0, clientY: 0 })
    const placed = last<DraftField>(onPlace)
    expect(placed.x).toBe(0)
    expect(placed.y).toBe(0)
  })

  it('carries the label of a text tool', () => {
    const { layer, onPlace } = setup({ tool: { type: 'text', recipientKey: 'sam', label: 'VAT number' }, fields: [] })
    fireEvent.click(layer, { clientX: 400, clientY: 400 })
    expect(last<DraftField>(onPlace)).toMatchObject({ type: 'text', label: 'VAT number', required: false })
  })

  it('places from the keyboard at the centre of the page', () => {
    const { layer, onPlace } = setup({ tool: { type: 'signature', recipientKey: 'sam' }, fields: [] })
    fireEvent.keyDown(layer, { key: 'Enter' })
    const placed = last<DraftField>(onPlace)
    expect(placed.x + placed.width / 2).toBeCloseTo(0.5, 5)
  })

  it('places nothing when no tool is selected, and clears the selection instead', () => {
    const { layer, onPlace, onSelect } = setup({ tool: null })
    fireEvent.click(layer, { clientX: 500, clientY: 1000 })
    fireEvent.keyDown(layer, { key: 'Enter' })
    expect(onPlace).not.toHaveBeenCalled()
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it('a click on an existing field does not place another one', () => {
    const { onPlace } = setup({ tool: { type: 'signature', recipientKey: 'sam' } })
    fireEvent.click(screen.getByRole('button', { name: 'Signature for Sam, page 2' }), { clientX: 300, clientY: 500 })
    expect(onPlace).not.toHaveBeenCalled()
  })
})

describe('what is drawn', () => {
  it('draws only the fields on this page, in percentages', () => {
    setup({ fields: [field(), field({ id: 'f2', page: 1 })] })
    expect(screen.getAllByRole('button', { name: /Signature for Sam/ })).toHaveLength(1)
    const box = document.querySelector('[data-field-id="f1"]') as HTMLElement
    expect(box.style.left).toBe('20%')
    expect(box.style.top).toBe('20%')
    expect(box.style.width).toBe('25%')
    expect(box.style.height).toBe('6%')
  })

  it('names each field by type, person and page', () => {
    setup({ fields: [field(), field({ id: 'f2', type: 'text', label: 'VAT number', recipientKey: 'owner' })] })
    expect(screen.getByRole('button', { name: 'Signature for Sam, page 2' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'VAT number for you, page 2' })).toBeTruthy()
  })

  it('colours each field by its signer', () => {
    setup({
      fields: [field(), field({ id: 'f2', recipientKey: 'pat' }), field({ id: 'f3', recipientKey: 'owner' })],
    })
    const colourOf = (id: string): string | null =>
      document.querySelector(`[data-field-id="${id}"] [data-colour]`)?.getAttribute('data-colour') ?? null
    expect(colourOf('f1')).toBe('info')
    expect(colourOf('f2')).toBe('success')
    expect(colourOf('f3')).toBe('neutral')
  })

  it('shows handles and a remove button only on the selected field', () => {
    setup({ selectedId: null })
    expect(document.querySelectorAll('[data-handle]')).toHaveLength(0)
    cleanup()
    setup({ selectedId: 'f1' })
    expect(document.querySelectorAll('[data-handle]')).toHaveLength(8)
    expect(screen.getByRole('button', { name: 'Remove Signature for Sam, page 2' })).toBeTruthy()
  })
})

describe('moving', () => {
  function pointer(el: Element, type: 'pointerDown' | 'pointerMove' | 'pointerUp', x: number, y: number): void {
    fireEvent[type](el, { clientX: x, clientY: y, pointerId: 1, button: 0 })
  }

  it('selects on press and moves with the pointer, as fractions of the page', () => {
    const { onSelect, onChange } = setup({ selectedId: 'f1' })
    const button = screen.getByRole('button', { name: 'Signature for Sam, page 2' })
    pointer(button, 'pointerDown', 300, 500)
    expect(onSelect).toHaveBeenCalledWith('f1')
    pointer(button, 'pointerMove', 400, 600)
    const moved = last<DraftField>(onChange)
    expect(moved.x).toBeCloseTo(0.3, 6)
    expect(moved.y).toBeCloseTo(0.25, 6)
    expect(moved).toMatchObject({ id: 'f1', width: 0.25, height: 0.06 })
  })

  it('always measures from where the press started, so a long drag does not drift', () => {
    const { onChange } = setup({ selectedId: 'f1' })
    const button = screen.getByRole('button', { name: 'Signature for Sam, page 2' })
    pointer(button, 'pointerDown', 300, 500)
    pointer(button, 'pointerMove', 350, 500)
    pointer(button, 'pointerMove', 400, 500)
    expect(last<DraftField>(onChange).x).toBeCloseTo(0.3, 6)
  })

  it('stops at every edge of the page', () => {
    const { onChange } = setup({ selectedId: 'f1' })
    const button = screen.getByRole('button', { name: 'Signature for Sam, page 2' })
    pointer(button, 'pointerDown', 300, 500)
    pointer(button, 'pointerMove', 99999, 99999)
    const far = last<DraftField>(onChange)
    expect(far.x + far.width).toBeCloseTo(1, 6)
    expect(far.y + far.height).toBeCloseTo(1, 6)
    pointer(button, 'pointerMove', -99999, -99999)
    expect(last<DraftField>(onChange)).toMatchObject({ x: 0, y: 0 })
  })

  it('stops moving after the pointer is released', () => {
    const { onChange } = setup({ selectedId: 'f1' })
    const button = screen.getByRole('button', { name: 'Signature for Sam, page 2' })
    pointer(button, 'pointerDown', 300, 500)
    pointer(button, 'pointerUp', 300, 500)
    pointer(button, 'pointerMove', 400, 600)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('ignores the right mouse button', () => {
    const { onSelect } = setup()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Signature for Sam, page 2' }), { clientX: 1, clientY: 1, button: 2 })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('moves the same fraction when the page is drawn at another size', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 500, bottom: 1000, x: 0, y: 0, width: 500, height: 1000, toJSON: () => ({}),
    })
    const { onChange } = setup({ pageSize: { width: 500, height: 1000 }, selectedId: 'f1' })
    const button = screen.getByRole('button', { name: 'Signature for Sam, page 2' })
    pointer(button, 'pointerDown', 150, 250)
    pointer(button, 'pointerMove', 200, 300)
    expect(last<DraftField>(onChange).x).toBeCloseTo(0.3, 6)
    expect(last<DraftField>(onChange).y).toBeCloseTo(0.25, 6)
  })
})

describe('resizing', () => {
  function drag(handle: string, to: [number, number], from: [number, number] = [0, 0]): ReturnType<typeof setup> {
    const view = setup({ selectedId: 'f1' })
    const el = document.querySelector(`[data-handle="${handle}"]`) as Element
    fireEvent.pointerDown(el, { clientX: from[0], clientY: from[1], pointerId: 1, button: 0 })
    fireEvent.pointerMove(el, { clientX: to[0], clientY: to[1], pointerId: 1 })
    return view
  }

  it('the south-east handle grows the field and keeps its top-left corner', () => {
    const { onChange } = drag('se', [100, 200])
    const resized = last<DraftField>(onChange)
    expect(resized.x).toBe(0.2)
    expect(resized.y).toBe(0.2)
    expect(resized.width).toBeCloseTo(0.35, 6)
    expect(resized.height).toBeCloseTo(0.16, 6)
  })

  it('the north-west handle moves the top-left corner and keeps the bottom-right', () => {
    const { onChange } = drag('nw', [-100, -200])
    const resized = last<DraftField>(onChange)
    expect(resized.x).toBeCloseTo(0.1, 6)
    expect(resized.y).toBeCloseTo(0.1, 6)
    expect(resized.x + resized.width).toBeCloseTo(0.45, 6)
  })

  it('cannot be dragged smaller than the minimum for its type', () => {
    const { onChange } = drag('se', [-99999, -99999])
    const resized = last<DraftField>(onChange)
    expect(resized.width).toBe(MIN_FIELD_SIZE.signature.width)
    expect(resized.height).toBe(MIN_FIELD_SIZE.signature.height)
  })

  it('cannot be dragged past the edge of the page', () => {
    const { onChange } = drag('se', [99999, 99999])
    const resized = last<DraftField>(onChange)
    expect(resized.x + resized.width).toBeCloseTo(1, 6)
    expect(resized.y + resized.height).toBeCloseTo(1, 6)
  })
})

describe('keyboard', () => {
  const button = (): HTMLElement => screen.getByRole('button', { name: 'Signature for Sam, page 2' })

  it('arrow keys nudge by one pixel, Shift by ten', () => {
    const { onChange } = setup({ selectedId: 'f1' })
    fireEvent.keyDown(button(), { key: 'ArrowRight' })
    expect(last<DraftField>(onChange).x).toBeCloseTo(0.201, 6)
    fireEvent.keyDown(button(), { key: 'ArrowDown', shiftKey: true })
    expect(last<DraftField>(onChange).y).toBeCloseTo(0.205, 6)
  })

  it('Alt with an arrow resizes', () => {
    const { onChange } = setup({ selectedId: 'f1' })
    fireEvent.keyDown(button(), { key: 'ArrowRight', altKey: true, shiftKey: true })
    expect(last<DraftField>(onChange)).toMatchObject({ x: 0.2 })
    expect(last<DraftField>(onChange).width).toBeCloseTo(0.26, 6)
  })

  it('a nudge cannot push a field off the page', () => {
    const { onChange } = setup({ fields: [field({ x: 0, y: 0 })], selectedId: 'f1' })
    fireEvent.keyDown(button(), { key: 'ArrowLeft', shiftKey: true })
    fireEvent.keyDown(button(), { key: 'ArrowUp', shiftKey: true })
    expect(last<DraftField>(onChange)).toMatchObject({ x: 0, y: 0 })
  })

  it('Delete and Backspace remove the field', () => {
    const { onDelete } = setup({ selectedId: 'f1' })
    fireEvent.keyDown(button(), { key: 'Delete' })
    fireEvent.keyDown(button(), { key: 'Backspace' })
    expect(onDelete).toHaveBeenCalledTimes(2)
    expect(onDelete).toHaveBeenCalledWith('f1')
  })

  it('focusing a field selects it', () => {
    const { onSelect } = setup()
    fireEvent.focus(button())
    expect(onSelect).toHaveBeenCalledWith('f1')
  })

  it('other keys change nothing', () => {
    const { onChange, onDelete } = setup({ selectedId: 'f1' })
    fireEvent.keyDown(button(), { key: 'a' })
    expect(onChange).not.toHaveBeenCalled()
    expect(onDelete).not.toHaveBeenCalled()
  })
})

describe('deleting', () => {
  it('the remove button deletes the selected field', () => {
    const { onDelete } = setup({ selectedId: 'f1' })
    fireEvent.click(screen.getByRole('button', { name: 'Remove Signature for Sam, page 2' }))
    expect(onDelete).toHaveBeenCalledWith('f1')
  })
})
