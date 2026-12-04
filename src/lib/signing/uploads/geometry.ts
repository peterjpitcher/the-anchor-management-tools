import type { FractionRect, PageGeometry, PageRotation } from './types'

/**
 * Page geometry for uploaded documents: the one place the maths between "a fraction of the page
 * as the reader sees it" and "a point in the PDF's own coordinate space" lives. Pure, so the
 * browser (placing fields) and the server (stamping them) share it.
 *
 * Fractions are measured from the top-left of the DISPLAYED page: the crop box with the page's
 * rotation applied. PDF user space counts from the bottom-left of the UNROTATED crop box.
 */

export interface PdfRect {
  /** User-space coordinates of the BOTTOM-LEFT corner of the field as the reader sees it. */
  x: number
  y: number
  /** Size in the reader's orientation (not swapped back). */
  width: number
  height: number
  /** Pass to pdf-lib as degrees(rotate) for text and images so they read upright. */
  rotate: PageRotation
}

/** The database keeps field positions as numeric(8,6): six decimal places. */
export const FRACTION_DECIMALS = 6
const MICRO = 10 ** FRACTION_DECIMALS

/** A fraction in millionths, the unit the database rounds to. Integer maths avoids 0.1 + 0.2 traps. */
export function toMicro(value: number): number {
  return Math.round(value * MICRO)
}

/** Round to the six decimal places the database stores. */
export function roundFraction(value: number): number {
  return toMicro(value) / MICRO
}

/** Displayed size of a page from its crop box and rotation. */
export function displayedSize(
  cropBox: { width: number; height: number },
  rotation: PageRotation
): { width: number; height: number } {
  return rotation === 90 || rotation === 270
    ? { width: cropBox.height, height: cropBox.width }
    : { width: cropBox.width, height: cropBox.height }
}

/** Fractions from the displayed page's top-left to a PDF rectangle. */
export function fractionToPdfRect(rect: FractionRect, page: PageGeometry): PdfRect {
  const { cropBox, rotation } = page
  const cw = cropBox.width
  const ch = cropBox.height
  const displayed = displayedSize(cropBox, rotation)
  const width = rect.width * displayed.width
  const height = rect.height * displayed.height
  // The reader's bottom-left corner, as a displayed point: from the left, from the top.
  const a = rect.x * displayed.width
  const b = rect.y * displayed.height + height

  let x: number
  let y: number
  switch (rotation) {
    case 90:
      x = b
      y = a
      break
    case 180:
      x = cw - a
      y = b
      break
    case 270:
      x = cw - b
      y = ch - a
      break
    default:
      x = a
      y = ch - b
  }
  return { x: x + cropBox.x, y: y + cropBox.y, width, height, rotate: rotation }
}

/** Inverse, for tests and for clicks on a rendered page. Takes a user-space point. */
export function pdfPointToFraction(point: { x: number; y: number }, page: PageGeometry): { x: number; y: number } {
  const { cropBox, rotation } = page
  const cw = cropBox.width
  const ch = cropBox.height
  const displayed = displayedSize(cropBox, rotation)
  const ux = point.x - cropBox.x
  const uy = point.y - cropBox.y

  let a: number
  let b: number
  switch (rotation) {
    case 90:
      a = uy
      b = ux
      break
    case 180:
      a = cw - ux
      b = uy
      break
    case 270:
      a = ch - uy
      b = cw - ux
      break
    default:
      a = ux
      b = ch - uy
  }
  return { x: a / displayed.width, y: b / displayed.height }
}

/**
 * Clamp a rectangle to the page and to a minimum size per field type. The result is rounded to
 * the database's six places and still satisfies x + width <= 1 and y + height <= 1 after rounding
 * (signing_fields_inside_page), so a field the screen accepts is never refused at Send.
 */
export function clampFraction(rect: FractionRect, min: { width: number; height: number }): FractionRect {
  const widthMicro = Math.min(MICRO, Math.max(toMicro(min.width), toMicro(rect.width)))
  const heightMicro = Math.min(MICRO, Math.max(toMicro(min.height), toMicro(rect.height)))
  const xMicro = Math.min(MICRO - widthMicro, Math.max(0, toMicro(rect.x)))
  const yMicro = Math.min(MICRO - heightMicro, Math.max(0, toMicro(rect.y)))
  return { x: xMicro / MICRO, y: yMicro / MICRO, width: widthMicro / MICRO, height: heightMicro / MICRO }
}
