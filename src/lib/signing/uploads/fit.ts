/**
 * How a signature or a typed value is sized inside its box. Pure maths, no DOM and no PDF, so the
 * signer's page (on screen, in pixels) and the stamp (on the PDF, in points) use the one set of
 * rules and a signer sees on the page what lands in the finished document.
 *
 * Both work in the box's own units; the padding is a share of the box's shorter side, so it scales
 * with the box and the two agree whatever the zoom.
 */

/** A typed signature is drawn at this share of its box's height, and shrunk only as far as it must to fit the width. */
export const SIGNATURE_HEIGHT_FRACTION = 0.75

/** The share of a box's shorter side left empty on every side of a signature. */
export const BOX_PADDING_FRACTION = 0.05

/**
 * One line of the signature script font (Allura) is this many times its font size, ascender to
 * descender. It is what pdf-lib reports for the file (`heightAtSize(1, { descender: true })`);
 * tests/lib/signing/uploads/fit.test.ts checks it against the font itself.
 */
export const SIGNATURE_FONT_LINE_HEIGHT = 1.25

export function boxPadding(boxWidth: number, boxHeight: number): number {
  return Math.max(0, Math.min(boxWidth, boxHeight)) * BOX_PADDING_FRACTION
}

export interface FitTextInput {
  boxWidth: number
  boxHeight: number
  /** The text's width at a font size of 1 (so it scales linearly). 0 or less when unknown: only the height limits. */
  widthPerUnit: number
  /** One line's height at a font size of 1. */
  lineHeightPerUnit: number
  /** The most of the box's height the font size may take. */
  heightFraction: number
  /** Never larger than this (default: no limit). */
  maxSize?: number
  /** Never smaller than this (default 0): a floor the caller clips with an ellipsis below. */
  minSize?: number
}

/**
 * The largest font size at which the whole text fits the box: capped by the height share, by the
 * line fitting between the paddings, and by the text's width fitting between the paddings.
 */
export function fitTextSize(input: FitTextInput): number {
  const { boxWidth, boxHeight, widthPerUnit, lineHeightPerUnit, heightFraction, maxSize = Infinity, minSize = 0 } = input
  if (!(boxWidth > 0) || !(boxHeight > 0)) return Math.max(0, minSize)
  const padding = boxPadding(boxWidth, boxHeight)
  const byHeight = Math.min(boxHeight * heightFraction, (boxHeight - padding * 2) / Math.max(lineHeightPerUnit, 0.01))
  const byWidth = widthPerUnit > 0 ? (boxWidth - padding * 2) / widthPerUnit : Infinity
  const size = Math.min(byHeight, byWidth, maxSize)
  return Math.max(minSize, size)
}

/** The size of a typed signature in a box, by the rules above. */
export function fitTypedSignature(input: { boxWidth: number; boxHeight: number; widthPerUnit: number }): number {
  return fitTextSize({
    ...input,
    lineHeightPerUnit: SIGNATURE_FONT_LINE_HEIGHT,
    heightFraction: SIGNATURE_HEIGHT_FRACTION,
  })
}

/** An image scaled to fill its box less the padding, keeping its shape (never larger than the box). */
export function containImage(input: {
  boxWidth: number
  boxHeight: number
  imageWidth: number
  imageHeight: number
}): { width: number; height: number } {
  const { boxWidth, boxHeight, imageWidth, imageHeight } = input
  if (!(imageWidth > 0) || !(imageHeight > 0) || !(boxWidth > 0) || !(boxHeight > 0)) return { width: 0, height: 0 }
  const padding = boxPadding(boxWidth, boxHeight)
  const scale = Math.min(Math.max(1e-6, boxWidth - padding * 2) / imageWidth, Math.max(1e-6, boxHeight - padding * 2) / imageHeight)
  return { width: imageWidth * scale, height: imageHeight * scale }
}
