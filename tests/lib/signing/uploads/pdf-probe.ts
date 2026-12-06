import { PDFDocument, degrees } from 'pdf-lib'
import { inspectPdf } from '@/lib/signing/uploads/pdf-inspect'
import type { PageGeometry } from '@/lib/signing/uploads/types'

/**
 * Test helpers for the stamping tests: build fixture PDFs and read back what was drawn on a page,
 * in the page as the reader sees it (points from the top-left), using pdf.js. This is independent
 * of the stamping maths (fractionToPdfRect), so a test that uses it checks the real result.
 */

export interface PageSpec {
  size?: [number, number]
  rotate?: 0 | 90 | 180 | 270
  /** A crop box smaller than the media box, in user space. */
  crop?: { x: number; y: number; width: number; height: number }
}

export async function makeFixturePdf(pages: PageSpec[]): Promise<{ pdf: Buffer; geometry: PageGeometry[] }> {
  const doc = await PDFDocument.create()
  for (const spec of pages) {
    const page = doc.addPage(spec.size ?? [595.28, 841.89])
    if (spec.crop) page.setCropBox(spec.crop.x, spec.crop.y, spec.crop.width, spec.crop.height)
    if (spec.rotate) page.setRotation(degrees(spec.rotate))
  }
  const pdf = Buffer.from(await doc.save())
  const inspected = await inspectPdf(pdf)
  if (!inspected.ok) throw new Error(`fixture unreadable: ${inspected.code}`)
  return { pdf, geometry: inspected.pages }
}

export interface Mark {
  kind: 'text' | 'image' | 'path'
  text?: string
  /** Displayed page, points, origin top-left. */
  box: { x0: number; y0: number; x1: number; y1: number }
}

type Matrix = [number, number, number, number, number, number]

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ]
}

function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

function boxOf(points: Array<[number, number]>): Mark['box'] {
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
}

/** Everything drawn on a page: text runs, images and stroked paths, with their displayed boxes. */
export async function readMarks(pdf: Buffer | Uint8Array, pageNumber: number): Promise<Mark[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const loading = pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 })
  const document = await loading.promise
  try {
    const page = await document.getPage(pageNumber)
    const viewport = page.getViewport({ scale: 1 })
    const vt = viewport.transform as Matrix
    const marks: Mark[] = []

    const content = await page.getTextContent()
    for (const item of content.items) {
      if (!('str' in item) || item.str.trim().length === 0) continue
      const [a, b, c, d, e, f] = item.transform as number[]
      const along = Math.hypot(a, b) || 1
      const up = Math.hypot(c, d) || 1
      const w = item.width
      const h = item.height || up
      // Ink extent of a line: from a little below the baseline to about the cap height, not the
      // font's whole em box (which every font draws partly empty).
      const low = -0.22 * h
      const high = 0.75 * h
      const corners: Array<[number, number]> = [
        [e + (c / up) * low, f + (d / up) * low],
        [e + (a / along) * w + (c / up) * low, f + (b / along) * w + (d / up) * low],
        [e + (c / up) * high, f + (d / up) * high],
        [e + (a / along) * w + (c / up) * high, f + (b / along) * w + (d / up) * high],
      ]
      marks.push({ kind: 'text', text: item.str, box: boxOf(corners.map(([x, y]) => apply(vt, x, y))) })
    }

    const list = await page.getOperatorList()
    const { OPS } = pdfjs
    let ctm: Matrix = [1, 0, 0, 1, 0, 0]
    const stack: Matrix[] = []
    for (let i = 0; i < list.fnArray.length; i += 1) {
      const fn = list.fnArray[i]
      const args = list.argsArray[i] as unknown
      if (fn === OPS.save) stack.push(ctm)
      else if (fn === OPS.restore) ctm = stack.pop() ?? ctm
      else if (fn === OPS.transform) ctm = multiply(ctm, Array.from(args as number[]) as Matrix)
      else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
        const m = multiply(vt, ctm)
        marks.push({ kind: 'image', box: boxOf([apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)]) })
      } else if (fn === OPS.constructPath) {
        const [paintOp, , minMax] = args as [number, unknown, ArrayLike<number>]
        if (paintOp !== OPS.stroke && paintOp !== OPS.fill && paintOp !== OPS.closeStroke && paintOp !== OPS.fillStroke) continue
        const m = multiply(vt, ctm)
        const [x0, y0, x1, y1] = Array.from(minMax)
        marks.push({ kind: 'path', box: boxOf([apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)]) })
      }
    }
    return marks
  } finally {
    await document.destroy()
  }
}

/** The field's rectangle in displayed points (top-left origin), from its fractions. */
export function expectedBox(
  field: { x: number; y: number; width: number; height: number },
  page: PageGeometry
): Mark['box'] {
  return {
    x0: field.x * page.width,
    y0: field.y * page.height,
    x1: (field.x + field.width) * page.width,
    y1: (field.y + field.height) * page.height,
  }
}

/** Marks that are not inside `box` (with a small tolerance for glyph metrics). */
export function marksOutside(marks: Mark[], box: Mark['box'], tolerance = 0.6): Mark[] {
  return marks.filter(
    (m) => m.box.x0 < box.x0 - tolerance || m.box.y0 < box.y0 - tolerance || m.box.x1 > box.x1 + tolerance || m.box.y1 > box.y1 + tolerance
  )
}

/** Marks that overlap the box at all. */
export function marksTouching(marks: Mark[], box: Mark['box']): Mark[] {
  return marks.filter((m) => m.box.x1 > box.x0 && m.box.x0 < box.x1 && m.box.y1 > box.y0 && m.box.y0 < box.y1)
}
