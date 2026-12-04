import { clampFraction } from '@/lib/signing/uploads/geometry'
import { DEFAULT_FIELD_SIZE, MIN_FIELD_SIZE, SIGNER_COLOURS } from '@/lib/signing/uploads/fields'
import {
  OWNER_RECIPIENT_KEY,
  type DraftField,
  type DraftRecipient,
  type FractionRect,
  type PageGeometry,
  type UploadFieldType,
} from '@/lib/signing/uploads/types'

/**
 * The pure maths behind the placement canvas. Nothing here touches the DOM, so it is tested
 * directly. Every rectangle is a fraction of the DISPLAYED page, measured from its top-left:
 * pdf.js draws a page with its own rotation and crop box already applied, so the overlay never
 * needs rotation maths of its own. The rotation and crop box are handled once, in
 * `@/lib/signing/uploads/geometry`, when the server stamps the field into the PDF.
 */

export interface PixelSize {
  width: number
  height: number
}

export interface PixelBox extends PixelSize {
  left: number
  top: number
}

export type ResizeHandle = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw'

export const RESIZE_HANDLES: readonly ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** How far an arrow key moves a field, in screen pixels at the current zoom. Shift takes the larger step. */
export const NUDGE_PIXELS = 1
export const NUDGE_PIXELS_LARGE = 10

export type SignerColour = (typeof SIGNER_COLOURS)[number]

/** Height of a page box for a given width, keeping the aspect ratio of the displayed page. */
export function pageHeightForWidth(page: Pick<PageGeometry, 'width' | 'height'>, width: number): number {
  if (!(page.width > 0) || !(page.height > 0) || !(width > 0)) return 0
  return Math.round((width * page.height) / page.width)
}

/** A screen point as a fraction of a box, kept inside it. A box with no size gives the top-left corner. */
export function pointToFraction(point: { x: number; y: number }, box: PixelBox): { x: number; y: number } {
  if (!(box.width > 0) || !(box.height > 0)) return { x: 0, y: 0 }
  const x = (point.x - box.left) / box.width
  const y = (point.y - box.top) / box.height
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }
}

/** A fraction rectangle as pixels inside a box of the given size. */
export function fractionToPixels(rect: FractionRect, size: PixelSize): { left: number; top: number; width: number; height: number } {
  return {
    left: rect.x * size.width,
    top: rect.y * size.height,
    width: rect.width * size.width,
    height: rect.height * size.height,
  }
}

/** A new field of the default size centred on a click, pulled back inside the page by clampFraction. */
export function placementRect(type: UploadFieldType, centre: { x: number; y: number }): FractionRect {
  const size = DEFAULT_FIELD_SIZE[type]
  return clampFraction(
    { x: centre.x - size.width / 2, y: centre.y - size.height / 2, width: size.width, height: size.height },
    MIN_FIELD_SIZE[type]
  )
}

/** Move a rectangle by a pixel distance. Stays inside the page. */
export function moveRect(
  start: FractionRect,
  delta: { dx: number; dy: number },
  size: PixelSize,
  type: UploadFieldType
): FractionRect {
  if (!(size.width > 0) || !(size.height > 0)) return clampFraction(start, MIN_FIELD_SIZE[type])
  return clampFraction(
    { ...start, x: start.x + delta.dx / size.width, y: start.y + delta.dy / size.height },
    MIN_FIELD_SIZE[type]
  )
}

/**
 * Drag one handle by a pixel distance. The opposite edges stay where they are. The moving edge
 * stops at the page edge and at the type's minimum size, so a field can neither leave the page
 * nor be dragged inside out.
 */
export function resizeRect(
  start: FractionRect,
  handle: ResizeHandle,
  delta: { dx: number; dy: number },
  size: PixelSize,
  type: UploadFieldType
): FractionRect {
  const min = MIN_FIELD_SIZE[type]
  if (!(size.width > 0) || !(size.height > 0)) return clampFraction(start, min)
  const dx = delta.dx / size.width
  const dy = delta.dy / size.height
  let left = start.x
  let right = start.x + start.width
  let top = start.y
  let bottom = start.y + start.height

  if (handle.includes('w')) left = Math.min(right - min.width, Math.max(0, left + dx))
  if (handle.includes('e')) right = Math.max(left + min.width, Math.min(1, right + dx))
  if (handle.includes('n')) top = Math.min(bottom - min.height, Math.max(0, top + dy))
  if (handle.includes('s')) bottom = Math.max(top + min.height, Math.min(1, bottom + dy))

  return clampFraction({ x: left, y: top, width: right - left, height: bottom - top }, min)
}

export type NudgeKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'

export function isNudgeKey(key: string): key is NudgeKey {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown'
}

/**
 * Arrow-key move, or resize from the bottom-right corner when `resize` is set. The step is
 * pixels at the current zoom (Shift: ten times larger), so a nudge looks the same at any zoom.
 */
export function nudgeRect(
  start: FractionRect,
  key: NudgeKey,
  options: { large: boolean; resize: boolean },
  size: PixelSize,
  type: UploadFieldType
): FractionRect {
  const step = options.large ? NUDGE_PIXELS_LARGE : NUDGE_PIXELS
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0
  return options.resize ? resizeRect(start, 'se', { dx, dy }, size, type) : moveRect(start, { dx, dy }, size, type)
}

/**
 * The colour a signer's fields wear. The owner is always neutral; outside signers take the five
 * remaining colours in list order, so the first signer is always the same colour and the owner
 * never shares one with signers one to five. A person who has been removed gets neutral.
 */
export function signerColourFor(recipientKey: string, recipients: readonly DraftRecipient[]): SignerColour {
  if (recipientKey === OWNER_RECIPIENT_KEY) return 'neutral'
  const sorted = [...recipients].sort((a, b) => a.order - b.order)
  const index = sorted.findIndex((recipient) => recipient.key === recipientKey)
  if (index < 0) return 'neutral'
  return SIGNER_COLOURS[index % (SIGNER_COLOURS.length - 1)]
}

export const FIELD_TYPE_LABEL: Record<UploadFieldType, string> = {
  signature: 'Signature',
  full_name: 'Name',
  date_signed: 'Date signed',
  text: 'Text',
  checkbox: 'Tick box',
}

/** The short text shown inside a field box. A text field shows its own label. */
export function fieldShortLabel(field: Pick<DraftField, 'type' | 'label'>): string {
  if (field.type === 'text') return field.label?.trim() || FIELD_TYPE_LABEL.text
  return FIELD_TYPE_LABEL[field.type]
}

/** "Signature for Sam, page 2": what a screen reader says for a field. */
export function fieldAccessibleName(
  field: Pick<DraftField, 'type' | 'label' | 'recipientKey' | 'page'>,
  recipients: readonly DraftRecipient[]
): string {
  const who =
    field.recipientKey === OWNER_RECIPIENT_KEY
      ? 'you'
      : recipients.find((recipient) => recipient.key === field.recipientKey)?.name.trim() || 'a removed signer'
  return `${fieldShortLabel(field)} for ${who}, page ${field.page}`
}
