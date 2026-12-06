// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PDFDocument, degrees } from 'pdf-lib'
import { inspectPdf } from '@/lib/signing/uploads/pdf-inspect'

async function makePdf(build?: (doc: PDFDocument) => void, pages = 1, size: [number, number] = [595.28, 841.89]): Promise<Buffer> {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i += 1) doc.addPage(size)
  build?.(doc)
  return Buffer.from(await doc.save())
}

describe('inspectPdf', () => {
  it('reads a plain A4 PDF', async () => {
    const result = await inspectPdf(await makePdf())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pages).toHaveLength(1)
    expect(result.pages[0]).toMatchObject({ page: 1, rotation: 0 })
    expect(result.pages[0].width).toBeCloseTo(595.28, 1)
    expect(result.flattened).toBeNull()
    expect(result.hadForm).toBe(false)
  })

  it('reads landscape and Letter sizes', async () => {
    const landscape = await inspectPdf(await makePdf(undefined, 1, [841.89, 595.28]))
    const letter = await inspectPdf(await makePdf(undefined, 1, [612, 792]))
    expect(landscape.ok && landscape.pages[0].width).toBeCloseTo(841.89, 1)
    expect(letter.ok && letter.pages[0].height).toBe(792)
  })

  it.each([90, 270])('swaps the displayed size for a page rotated %i degrees', async (angle) => {
    const result = await inspectPdf(await makePdf((doc) => doc.getPage(0).setRotation(degrees(angle))))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pages[0].rotation).toBe(angle)
    expect(result.pages[0].width).toBeCloseTo(841.89, 1)
    expect(result.pages[0].height).toBeCloseTo(595.28, 1)
  })

  it('reads a crop box with a non-zero origin', async () => {
    const result = await inspectPdf(await makePdf((doc) => doc.getPage(0).setCropBox(50, 60, 300, 400)))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pages[0].cropBox).toEqual({ x: 50, y: 60, width: 300, height: 400 })
  })

  it('flattens form fields', async () => {
    const bytes = await makePdf((doc) => {
      const form = doc.getForm()
      form.createTextField('name').addToPage(doc.getPage(0), { x: 50, y: 700, width: 200, height: 20 })
    })
    const result = await inspectPdf(bytes)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.hadForm).toBe(true)
    expect(result.flattened).not.toBeNull()
    const reloaded = await PDFDocument.load(result.flattened as Buffer)
    expect(reloaded.getForm().getFields()).toHaveLength(0)
  })

  it('refuses a password protected PDF', async () => {
    const doc = await PDFDocument.create()
    doc.addPage()
    // An /Encrypt entry in the trailer is what marks a PDF as protected.
    doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard', V: 1, R: 2 }))
    const bytes = Buffer.from(await doc.save({ useObjectStreams: false }))
    expect(await inspectPdf(bytes)).toEqual({ ok: false, code: 'password_protected' })
  })

  it('refuses text with a .pdf name', async () => {
    expect(await inspectPdf(Buffer.from('hello, this is not a pdf'))).toEqual({ ok: false, code: 'not_pdf' })
    expect(await inspectPdf(Buffer.alloc(0))).toEqual({ ok: false, code: 'not_pdf' })
  })

  it('refuses 101 pages', async () => {
    expect(await inspectPdf(await makePdf(undefined, 101))).toEqual({ ok: false, code: 'too_many_pages' })
  })

  it('refuses a file over 20 MB', async () => {
    expect(await inspectPdf(Buffer.alloc(20 * 1024 * 1024 + 1))).toEqual({ ok: false, code: 'too_large' })
  })

  it('refuses a truncated PDF as unreadable', async () => {
    const bytes = await makePdf(undefined, 3)
    const result = await inspectPdf(bytes.subarray(0, Math.floor(bytes.length / 3)))
    expect(result).toEqual({ ok: false, code: 'unreadable' })
  })
})
