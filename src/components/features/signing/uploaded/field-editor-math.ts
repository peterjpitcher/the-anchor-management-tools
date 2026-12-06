/**
 * Where a text box is filled in on the signer's page. Pure maths: no DOM, so it is tested alone.
 *
 * A box drawn large enough is typed into where it sits. A box too small to type in comfortably
 * (normal on a phone, where the page is scaled down) gets a small popover beside it instead.
 */

/** A box narrower or shorter than this, as drawn on screen in CSS pixels, is too small to type into. */
export const MIN_INLINE_WIDTH = 140
export const MIN_INLINE_HEIGHT = 28

/** The widest the popover is drawn, and the narrowest it is made when the box is narrow. */
export const POPOVER_MAX_WIDTH = 360
export const POPOVER_MIN_WIDTH = 240

export function needsPopover(boxWidth: number, boxHeight: number): boolean {
  return boxWidth < MIN_INLINE_WIDTH || boxHeight < MIN_INLINE_HEIGHT
}

export interface Rect {
  left: number
  top: number
  width: number
  height: number
}

export interface PopoverPlacement {
  left: number
  top: number
  width: number
  placement: 'below' | 'above'
  /** The tallest the panel may be: the visible area less the margins. Its contents scroll inside it. */
  maxHeight: number
}

/**
 * Puts a popover of `height` beside its box: below by default, above when there is not room below
 * and there is more above, and always kept inside the visible area (`viewport`, in the same
 * coordinates as `anchor`).
 */
export function placePopover(input: {
  anchor: Rect
  height: number
  viewport: Rect
  gap?: number
  margin?: number
  /** A panel with more in it (the signature chooser) asks for a wider floor and ceiling. */
  minWidth?: number
  maxWidth?: number
}): PopoverPlacement {
  const { anchor, viewport } = input
  const gap = input.gap ?? 6
  const margin = input.margin ?? 8
  const minWidth = input.minWidth ?? POPOVER_MIN_WIDTH
  const maxWidth = input.maxWidth ?? POPOVER_MAX_WIDTH
  const width = Math.max(0, Math.min(maxWidth, Math.max(anchor.width, minWidth), viewport.width - margin * 2))

  const maxHeight = Math.max(0, viewport.height - margin * 2)
  const panelHeight = Math.min(input.height, maxHeight)
  const viewportBottom = viewport.top + viewport.height
  const spaceBelow = viewportBottom - (anchor.top + anchor.height) - gap - margin
  const spaceAbove = anchor.top - viewport.top - gap - margin
  const placement = spaceBelow >= panelHeight || spaceBelow >= spaceAbove ? 'below' : 'above'

  const wantedTop = placement === 'below' ? anchor.top + anchor.height + gap : anchor.top - gap - panelHeight
  const lowest = viewportBottom - panelHeight - margin
  const highest = viewport.top + margin
  const top = lowest < highest ? highest : Math.min(Math.max(wantedTop, highest), lowest)

  const rightmost = viewport.left + viewport.width - width - margin
  const leftmost = viewport.left + margin
  const left = rightmost < leftmost ? leftmost : Math.min(Math.max(anchor.left, leftmost), rightmost)

  return { left, top, width, placement, maxHeight }
}
