import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib'
import type { PDFFont, PDFImage, PDFPage } from 'pdf-lib'
import { fractionToPdfRect, type PdfRect } from './geometry'
import { containImage, fitTypedSignature } from './fit'
import { readSignatureFont } from './font'
import type { PageGeometry } from './types'

/**
 * Draws the values people entered onto an uploaded PDF, at exactly the place their field was
 * put (plan D.1). Server only (pdf-lib, fontkit).
 *
 * Every position comes from `fractionToPdfRect`, the one place the page maths lives, so a rotated
 * page, a landscape page, a crop box and a non-A4 size are handled in one spot. Everything is
 * laid out in the reader's orientation and then turned onto the page's own axes by `rotate`.
 *
 * Fail closed: a page that does not match its stored geometry, a field on a page that is not
 * there, an unreadable image or a font that cannot be read throws. Nothing here returns a PDF
 * that is only partly stamped, because a signed document showing an empty box looks unsigned.
 */

/** Where a value goes: the field's own rectangle (fractions of the displayed page) and page. */
export interface PlacedField {
  /** 1-based. */
  page: number
  x: number
  y: number
  width: number
  height: number
  /** Only used to wrap a registered address over several lines. */
  label?: string | null
}

export type StampValue =
  | { kind: 'text'; text: string }
  | { kind: 'tick'; ticked: boolean }
  | { kind: 'typed_signature'; name: string }
  | { kind: 'image'; png: Buffer }

export interface Stamp {
  field: PlacedField
  value: StampValue
}

export interface StampInput {
  pdf: Buffer
  pages: PageGeometry[]
  stamps: Stamp[]
  /** Fields to outline only (the preview shows the signers' empty boxes). Nothing is written in them. */
  outlines?: PlacedField[]
}

/** The smallest a printed value is shrunk to before it is clipped with an ellipsis. */
export const MIN_TEXT_SIZE = 6
const MAX_TEXT_SIZE = 11
const ELLIPSIS = '...'
const PADDING = 1.5
const INK = rgb(0.05, 0.05, 0.15)
/** Fields where a longer value is wrapped over several lines rather than shrunk on one. */
const WRAPPED_LABELS = new Set(['Registered address'])

// ---------------------------------------------------------------------------
// Text preparation
// ---------------------------------------------------------------------------

/** Characters a keyboard or phone makes that plain fonts lack, by code point. */
const REPLACEMENTS = new Map<number, string>([
  [0x2018, "'"], [0x2019, "'"], [0x201a, "'"], [0x2032, "'"],
  [0x201c, '"'], [0x201d, '"'], [0x201e, '"'], [0x2033, '"'],
  [0x2013, '-'], [0x2014, '-'], [0x2212, '-'],
  [0x2026, '...'],
  [0x00a0, ' '], [0x2007, ' '], [0x202f, ' '],
  [0x0d, ' '], [0x0a, ' '], [0x09, ' '],
])

function straighten(text: string): string {
  let result = ''
  for (const character of text) result += REPLACEMENTS.get(character.codePointAt(0) ?? 0) ?? character
  return result
}

/** The characters a font can draw. */
type Encodable = (character: string) => boolean

function encodableBy(font: PDFFont): Encodable {
  const cache = new Map<string, boolean>()
  return (character) => {
    const known = cache.get(character)
    if (known !== undefined) return known
    let ok = true
    try {
      font.encodeText(character)
    } catch {
      ok = false
    }
    cache.set(character, ok)
    return ok
  }
}

function stripMarks(text: string): string {
  let result = ''
  for (const character of text.normalize('NFD')) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x300 || code > 0x36f) result += character
  }
  return result
}

/**
 * Text the font can draw. A character it lacks becomes its plain letter when it has one (the
 * name is never dropped), otherwise a question mark: the true value is on the signing record.
 */
function drawable(text: string, canDraw: Encodable): string {
  let result = ''
  for (const character of straighten(text).normalize('NFC')) {
    if (canDraw(character)) {
      result += character
      continue
    }
    const base = stripMarks(character)
    result += base !== character && base.length > 0 && [...base].every(canDraw) ? base : '?'
  }
  return result.replace(/ {2,}/g, ' ').trim()
}

function clip(font: PDFFont, text: string, size: number, maxWidth: number): string {
  let clipped = text
  while (clipped.length > 0 && font.widthOfTextAtSize(clipped + ELLIPSIS, size) > maxWidth) clipped = clipped.slice(0, -1)
  return clipped.trimEnd() + ELLIPSIS
}

function fitOneLine(font: PDFFont, text: string, startSize: number, maxWidth: number): { text: string; size: number } {
  const floor = Math.min(MIN_TEXT_SIZE, startSize)
  let size = startSize
  while (size > floor && font.widthOfTextAtSize(text, size) > maxWidth) size = Math.max(floor, size - 0.25)
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return { text, size }
  return { text: clip(font, text, size, maxWidth), size }
}

function wrapWords(font: PDFFont, text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = []
  let current = ''
  for (const word of text.split(' ')) {
    const candidate = current ? `${current} ${word}` : word
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate
      continue
    }
    if (current) lines.push(current)
    // A single word wider than the box is broken by characters.
    let rest = word
    while (font.widthOfTextAtSize(rest, size) > maxWidth && rest.length > 1) {
      let cut = rest.length - 1
      while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut -= 1
      lines.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    current = rest
  }
  if (current) lines.push(current)
  return lines
}

// ---------------------------------------------------------------------------
// Drawing in the reader's orientation
// ---------------------------------------------------------------------------

/**
 * A point `dx` to the right and `dy` up from the field's bottom-left corner, as the reader sees
 * the page, in the page's own coordinates. The page is shown turned clockwise by `rotate`, so
 * the reader's "right" is (cos, sin) in page space.
 */
function pointIn(rect: PdfRect, dx: number, dy: number): { x: number; y: number } {
  const angle = (rect.rotate * Math.PI) / 180
  const cos = Math.round(Math.cos(angle) * 1e9) / 1e9
  const sin = Math.round(Math.sin(angle) * 1e9) / 1e9
  return { x: rect.x + dx * cos - dy * sin, y: rect.y + dx * sin + dy * cos }
}

interface ScriptFont {
  font: PDFFont
  canDraw: Encodable
}

interface Fonts {
  helvetica: PDFFont
  helveticaCanDraw: Encodable
  script: () => Promise<ScriptFont>
}

function drawLine(page: PDFPage, rect: PdfRect, font: PDFFont, text: string, size: number, dx: number, dy: number): void {
  const at = pointIn(rect, dx, dy)
  page.drawText(text, { x: at.x, y: at.y, size, font, color: INK, rotate: degrees(rect.rotate) })
}

/** Vertical offset from the box bottom that centres a line of text on its box. */
function centredBaseline(font: PDFFont, size: number, boxHeight: number): number {
  const ascent = font.heightAtSize(size, { descender: false })
  const descent = font.heightAtSize(size, { descender: true }) - ascent
  return (boxHeight - ascent) / 2 + descent
}

/**
 * Vertical offset that centres the font's whole line (ascender to descender) on the box. This is
 * how a browser centres a line of text, so the signer's preview and the stamp agree. A script font
 * draws its ink around the middle of that line, which a cap-height centring would push to the top.
 */
function lineBoxBaseline(font: PDFFont, size: number, boxHeight: number): number {
  const ascent = font.heightAtSize(size, { descender: false })
  const total = font.heightAtSize(size, { descender: true })
  return (boxHeight - total) / 2 + (total - ascent)
}

function stampWrapped(page: PDFPage, rect: PdfRect, value: string, font: PDFFont): void {
  const maxWidth = Math.max(1, rect.width - PADDING * 2)
  const available = Math.max(1, rect.height - PADDING * 2)
  const floor = Math.min(MIN_TEXT_SIZE, Math.max(1, rect.height))
  let size = Math.max(floor, Math.min(MAX_TEXT_SIZE, rect.height / 2))
  for (;;) {
    const lineHeight = size * 1.15
    const lines = wrapWords(font, value, size, maxWidth)
    const room = Math.max(1, Math.floor(available / lineHeight))
    if (lines.length <= room || size <= floor) {
      const shown = lines.slice(0, room)
      if (lines.length > room) shown[room - 1] = clip(font, `${shown[room - 1]} ${lines.slice(room).join(' ')}`, size, maxWidth)
      shown.forEach((line, index) => {
        // First baseline sits one ascent below the top padding; each further line one line lower.
        const top = rect.height - PADDING
        drawLine(page, rect, font, line, size, PADDING, top - size * 0.85 - index * lineHeight)
      })
      return
    }
    size = Math.max(floor, size - 0.5)
  }
}

function stampText(page: PDFPage, rect: PdfRect, text: string, fonts: Fonts, wrap: boolean): void {
  const value = drawable(text, fonts.helveticaCanDraw)
  if (value.length === 0) return
  if (wrap) {
    stampWrapped(page, rect, value, fonts.helvetica)
    return
  }
  const startSize = Math.max(1, Math.min(MAX_TEXT_SIZE, rect.height * 0.7))
  const fitted = fitOneLine(fonts.helvetica, value, startSize, Math.max(1, rect.width - PADDING * 2))
  drawLine(page, rect, fonts.helvetica, fitted.text, fitted.size, PADDING, centredBaseline(fonts.helvetica, fitted.size, rect.height))
}

async function stampTypedSignature(page: PDFPage, rect: PdfRect, name: string, fonts: Fonts): Promise<void> {
  const { font, canDraw } = await fonts.script()
  const value = drawable(name, canDraw)
  if (value.length === 0) return
  // Sized by the one set of rules the signer's page uses too (fit.ts): about 75% of the box
  // height, shrunk only as far as the whole name needs to fit the width.
  const widthPerUnit = font.widthOfTextAtSize(value, 1)
  const size = fitTypedSignature({ boxWidth: rect.width, boxHeight: rect.height, widthPerUnit })
  drawLine(page, rect, font, value, size, (rect.width - widthPerUnit * size) / 2, lineBoxBaseline(font, size, rect.height))
}

function stampTick(page: PDFPage, rect: PdfRect): void {
  // A tick is drawn as two strokes, never a font glyph that a viewer may not have.
  const side = Math.min(rect.width, rect.height)
  const left = (rect.width - side) / 2
  const bottom = (rect.height - side) / 2
  const points = [
    pointIn(rect, left + side * 0.18, bottom + side * 0.5),
    pointIn(rect, left + side * 0.42, bottom + side * 0.2),
    pointIn(rect, left + side * 0.84, bottom + side * 0.8),
  ]
  const thickness = Math.max(0.8, side * 0.12)
  page.drawLine({ start: points[0], end: points[1], thickness, color: INK })
  page.drawLine({ start: points[1], end: points[2], thickness, color: INK })
}

function outlineBox(page: PDFPage, rect: PdfRect): void {
  const corners = [pointIn(rect, 0, 0), pointIn(rect, rect.width, 0), pointIn(rect, rect.width, rect.height), pointIn(rect, 0, rect.height)]
  for (let index = 0; index < corners.length; index += 1) {
    page.drawLine({
      start: corners[index],
      end: corners[(index + 1) % corners.length],
      thickness: 0.8,
      color: rgb(0.2, 0.4, 0.8),
      dashArray: [3, 2],
    })
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The live page must be the page the geometry was read from, or the boxes would land elsewhere. */
function checkGeometry(page: PDFPage, geometry: PageGeometry): void {
  const rotation = ((Math.round(page.getRotation().angle) % 360) + 360) % 360
  const crop = page.getCropBox()
  const same = (a: number, b: number): boolean => Math.abs(a - b) < 0.01
  if (
    rotation !== geometry.rotation ||
    !same(Math.min(crop.x, crop.x + crop.width), geometry.cropBox.x) ||
    !same(Math.min(crop.y, crop.y + crop.height), geometry.cropBox.y) ||
    !same(Math.abs(crop.width), geometry.cropBox.width) ||
    !same(Math.abs(crop.height), geometry.cropBox.height)
  ) {
    throw new Error(`Stamping stopped: page ${geometry.page} is not the page the fields were placed on.`)
  }
}

export async function stampFields(input: StampInput): Promise<Buffer> {
  let document: PDFDocument
  try {
    document = await PDFDocument.load(input.pdf, { updateMetadata: false })
  } catch (error) {
    throw new Error(`Stamping stopped: the PDF could not be read (${error instanceof Error ? error.message : String(error)}).`)
  }
  document.registerFontkit(fontkit)

  const pdfPages = document.getPages()
  if (pdfPages.length !== input.pages.length) {
    throw new Error(`Stamping stopped: the PDF has ${pdfPages.length} pages but its geometry lists ${input.pages.length}.`)
  }

  const helvetica = await document.embedFont(StandardFonts.Helvetica)
  let script: ScriptFont | null = null
  const fonts: Fonts = {
    helvetica,
    helveticaCanDraw: encodableBy(helvetica),
    script: async () => {
      if (!script) {
        // A missing font throws here: a typed signature is never silently left off.
        const bytes = await readSignatureFont()
        // Not subset: pdf-lib's subsetting of this font draws only one letter of a name (found by
        // looking at a rendered page, 4 December 2026). The whole font is about 240 KB.
        const font = await document.embedFont(bytes, { subset: false })
        script = { font, canDraw: encodableBy(font) }
      }
      return script
    },
  }

  const locate = (field: PlacedField): { page: PDFPage; rect: PdfRect } => {
    const geometry = input.pages.find((candidate) => candidate.page === field.page)
    const page = geometry ? pdfPages[geometry.page - 1] : undefined
    if (!geometry || !page) throw new Error(`Stamping stopped: a field is on page ${field.page}, which does not exist.`)
    checkGeometry(page, geometry)
    if (![field.x, field.y, field.width, field.height].every(Number.isFinite) || field.width <= 0 || field.height <= 0) {
      throw new Error('Stamping stopped: a field has no usable position.')
    }
    return { page, rect: fractionToPdfRect(field, geometry) }
  }

  // Images are embedded once per distinct file.
  const embeddedImages = new Map<string, PDFImage>()

  for (const stamp of input.stamps) {
    const { page, rect } = locate(stamp.field)
    const value = stamp.value
    switch (value.kind) {
      case 'text':
        stampText(page, rect, value.text, fonts, WRAPPED_LABELS.has((stamp.field.label ?? '').trim()))
        break
      case 'tick':
        if (value.ticked) stampTick(page, rect)
        break
      case 'typed_signature':
        await stampTypedSignature(page, rect, value.name, fonts)
        break
      case 'image': {
        const key = value.png.toString('base64')
        let image = embeddedImages.get(key)
        if (!image) {
          try {
            image = await document.embedPng(value.png)
          } catch (error) {
            throw new Error(`Stamping stopped: a signature image could not be read (${error instanceof Error ? error.message : String(error)}).`)
          }
          embeddedImages.set(key, image)
        }
        const { width, height } = containImage({ boxWidth: rect.width, boxHeight: rect.height, imageWidth: image.width, imageHeight: image.height })
        const at = pointIn(rect, (rect.width - width) / 2, (rect.height - height) / 2)
        page.drawImage(image, { x: at.x, y: at.y, width, height, rotate: degrees(rect.rotate) })
        break
      }
    }
  }

  for (const field of input.outlines ?? []) {
    const { page, rect } = locate(field)
    outlineBox(page, rect)
  }

  return Buffer.from(await document.save())
}
