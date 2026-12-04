import { EncryptedPDFError, PDFDocument } from 'pdf-lib'
import { MAX_PDF_BYTES, MAX_PDF_PAGES } from './limits'
import { displayedSize } from './geometry'
import type { PageGeometry, PageRotation } from './types'

/**
 * Looks at an uploaded PDF on the server and decides whether it can be used (plan C.2). Page
 * geometry always comes from here, never from the browser: a crop box or a rotation that cannot
 * be read refuses the whole file as unreadable. Server only (pdf-lib).
 */

export type PdfInspectFailure = 'not_pdf' | 'too_large' | 'too_many_pages' | 'password_protected' | 'unreadable'

export type PdfInspectResult =
  | {
      ok: true
      pages: PageGeometry[]
      /** The file with its form fields flattened, or null when there was nothing to flatten (use the bytes as uploaded). */
      flattened: Buffer | null
      hadForm: boolean
    }
  | { ok: false; code: PdfInspectFailure }

/** A PDF starts with %PDF- (readers accept it anywhere in the first kilobyte). The file name is never consulted. */
function hasPdfHeader(bytes: Buffer): boolean {
  return bytes.subarray(0, 1024).includes('%PDF-', 0, 'latin1')
}

function normaliseRotation(angle: number): PageRotation | null {
  if (!Number.isFinite(angle)) return null
  const turned = ((Math.round(angle) % 360) + 360) % 360
  return turned === 0 || turned === 90 || turned === 180 || turned === 270 ? turned : null
}

interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** Corners given in either order become a normal box (a few producers write them reversed). */
function normaliseBox(box: Box): Box {
  return {
    x: Math.min(box.x, box.x + box.width),
    y: Math.min(box.y, box.y + box.height),
    width: Math.abs(box.width),
    height: Math.abs(box.height),
  }
}

function intersect(a: Box, b: Box): Box | null {
  const x0 = Math.max(a.x, b.x)
  const y0 = Math.max(a.y, b.y)
  const x1 = Math.min(a.x + a.width, b.x + b.width)
  const y1 = Math.min(a.y + a.height, b.y + b.height)
  if (!(x1 > x0) || !(y1 > y0)) return null
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

export async function inspectPdf(bytes: Buffer): Promise<PdfInspectResult> {
  if (bytes.length > MAX_PDF_BYTES) return { ok: false, code: 'too_large' }
  if (bytes.length === 0 || !hasPdfHeader(bytes)) return { ok: false, code: 'not_pdf' }

  let document: PDFDocument
  try {
    document = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false })
  } catch (error) {
    // pdf-lib's own error class is not always the one its export names (it can arrive as a plain
    // Error), so the message is read too.
    if (error instanceof EncryptedPDFError || (error instanceof Error && /is encrypted/i.test(error.message))) {
      return { ok: false, code: 'password_protected' }
    }
    return { ok: false, code: 'unreadable' }
  }

  const pdfPages = document.getPages()
  if (pdfPages.length === 0) return { ok: false, code: 'unreadable' }
  if (pdfPages.length > MAX_PDF_PAGES) return { ok: false, code: 'too_many_pages' }

  const pages: PageGeometry[] = []
  try {
    for (let index = 0; index < pdfPages.length; index += 1) {
      const page = pdfPages[index]
      const media = normaliseBox(page.getMediaBox())
      const crop = intersect(normaliseBox(page.getCropBox()), media)
      const rotation = normaliseRotation(page.getRotation().angle)
      if (!crop || rotation === null) return { ok: false, code: 'unreadable' }
      const size = displayedSize(crop, rotation)
      if (!(size.width > 0) || !(size.height > 0) || !Number.isFinite(size.width + size.height + crop.x + crop.y)) {
        return { ok: false, code: 'unreadable' }
      }
      pages.push({ page: index + 1, cropBox: crop, rotation, width: size.width, height: size.height })
    }
  } catch {
    return { ok: false, code: 'unreadable' }
  }

  // Form fields are flattened so the owner's boxes sit on plain content and nobody can type into
  // the contract's own fields. A failure here is a refusal, never a silent skip.
  let hadForm = false
  let flattened: Buffer | null = null
  try {
    const form = document.getForm()
    const fields = form.getFields()
    if (fields.length > 0) {
      hadForm = true
      form.flatten()
      flattened = Buffer.from(await document.save())
    }
  } catch {
    return { ok: false, code: 'unreadable' }
  }

  return { ok: true, pages, flattened, hadForm }
}
