import { describe, expect, it } from 'vitest'
import { MIN_INLINE_HEIGHT, MIN_INLINE_WIDTH, needsPopover, placePopover } from '@/components/features/signing/uploaded/field-editor-math'

const VIEWPORT = { left: 0, top: 0, width: 400, height: 700 }

describe('needsPopover', () => {
  it('types in the box itself only when it is wide and tall enough', () => {
    expect(needsPopover(MIN_INLINE_WIDTH, MIN_INLINE_HEIGHT)).toBe(false)
    expect(needsPopover(MIN_INLINE_WIDTH - 1, 40)).toBe(true)
    expect(needsPopover(300, MIN_INLINE_HEIGHT - 1)).toBe(true)
    expect(needsPopover(90, 20)).toBe(true)
  })
})

describe('placePopover', () => {
  const anchor = { left: 50, top: 200, width: 100, height: 24 }

  it('goes below the box by default', () => {
    const placed = placePopover({ anchor, height: 100, viewport: VIEWPORT })
    expect(placed.placement).toBe('below')
    expect(placed.top).toBe(200 + 24 + 6)
    expect(placed.left).toBe(50)
  })

  it('goes above when there is no room below', () => {
    const low = { ...anchor, top: 650 }
    const placed = placePopover({ anchor: low, height: 100, viewport: VIEWPORT })
    expect(placed.placement).toBe('above')
    expect(placed.top).toBe(650 - 6 - 100)
  })

  it('stays inside the visible area sideways, and is never wider than it', () => {
    const right = { ...anchor, left: 380 }
    const placed = placePopover({ anchor: right, height: 100, viewport: VIEWPORT })
    expect(placed.left + placed.width).toBeLessThanOrEqual(400 - 8)
    const narrow = placePopover({ anchor, height: 100, viewport: { ...VIEWPORT, width: 200 } })
    expect(narrow.width).toBeLessThanOrEqual(200 - 16)
  })

  it('stays inside the visible area when a phone keyboard has shrunk it', () => {
    const shrunk = { left: 0, top: 0, width: 400, height: 260 }
    const placed = placePopover({ anchor, height: 100, viewport: shrunk })
    expect(placed.top + 100).toBeLessThanOrEqual(260 - 8)
    expect(placed.top).toBeGreaterThanOrEqual(8)
  })

  it('pins to the top margin when the popover is taller than the area', () => {
    const placed = placePopover({ anchor, height: 900, viewport: VIEWPORT })
    expect(placed.top).toBe(8)
  })

  it('limits the panel to the visible area less the margins, and still fits it on screen', () => {
    const short = { left: 0, top: 0, width: 640, height: 300 }
    const placed = placePopover({ anchor, height: 520, viewport: short })
    expect(placed.maxHeight).toBe(300 - 16)
    // A panel that tall is drawn at the cap, so it sits between the margins.
    expect(placed.top).toBe(8)
    expect(placed.top + placed.maxHeight).toBeLessThanOrEqual(300 - 8)
  })

  it('does not cap a panel that already fits', () => {
    const placed = placePopover({ anchor, height: 100, viewport: VIEWPORT })
    expect(placed.maxHeight).toBe(700 - 16)
  })
})
