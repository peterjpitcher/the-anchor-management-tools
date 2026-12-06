// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib'
import sharp from 'sharp'
import { SIGNATURE_FONT_EXPECTED_BYTES } from '@/lib/signing/uploads/limits'
import { stampFields, type PlacedField, type Stamp } from '@/lib/signing/uploads/pdf-stamp'
import { expectedBox, makeFixturePdf, marksOutside, marksTouching, readMarks, type PageSpec } from './pdf-probe'

/** The BaseFont names in the document (the file is compressed, so they are read through pdf-lib). */
async function baseFonts(bytes: Buffer): Promise<string> {
  const document = await PDFDocument.load(bytes)
  const names: string[] = []
  for (const [, object] of document.context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict) {
      const base = object.get(PDFName.of('BaseFont'))
      if (base instanceof PDFName) names.push(base.decodeText())
    }
  }
  return names.join(' ')
}

/** The size of the largest embedded stream once decoded: the whole script font when it is not subsetted. */
async function largestDecodedStream(bytes: Buffer): Promise<number> {
  const document = await PDFDocument.load(bytes)
  let largest = 0
  for (const [, object] of document.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream) largest = Math.max(largest, decodePDFRawStream(object).decode().length)
  }
  return largest
}

const FIELD: PlacedField = { page: 1, x: 0.2, y: 0.3, width: 0.4, height: 0.05 }
const TICK_FIELD: PlacedField = { page: 1, x: 0.2, y: 0.5, width: 0.04, height: 0.03 }
const SIGNATURE_FIELD: PlacedField = { page: 1, x: 0.3, y: 0.7, width: 0.35, height: 0.08 }

async function wideImage(): Promise<Buffer> {
  // Wider than the box, so scaling to fit must letterbox it, not stretch it.
  return sharp({ create: { width: 600, height: 100, channels: 4, background: { r: 10, g: 20, b: 120, alpha: 1 } } }).png().toBuffer()
}

const CASES: Array<{ name: string; spec: PageSpec }> = [
  { name: 'an unrotated A4 page', spec: {} },
  { name: 'a page rotated 90', spec: { rotate: 90 } },
  { name: 'a page rotated 180', spec: { rotate: 180 } },
  { name: 'a page rotated 270', spec: { rotate: 270 } },
  { name: 'a landscape page', spec: { size: [841.89, 595.28] } },
  { name: 'a landscape page rotated 90', spec: { size: [841.89, 595.28], rotate: 90 } },
  { name: 'a Letter page', spec: { size: [612, 792] } },
  { name: 'a page with a crop box away from the origin', spec: { size: [700, 900], crop: { x: 40, y: 60, width: 500, height: 700 } } },
  { name: 'a rotated 270 page with a crop box away from the origin', spec: { size: [700, 900], rotate: 270, crop: { x: 40, y: 60, width: 500, height: 700 } } },
  { name: 'a rotated 90 non-A4 page with a crop box', spec: { size: [650, 400], rotate: 90, crop: { x: 25, y: 30, width: 500, height: 300 } } },
]

describe.each(CASES)('stampFields on $name', ({ spec }) => {
  it('draws every kind of value inside its own box', async () => {
    const { pdf, geometry } = await makeFixturePdf([spec])
    const png = await wideImage()
    const stamps: Stamp[] = [
      { field: FIELD, value: { kind: 'text', text: 'Alice Example' } },
      { field: TICK_FIELD, value: { kind: 'tick', ticked: true } },
      { field: SIGNATURE_FIELD, value: { kind: 'image', png } },
    ]
    const stamped = await stampFields({ pdf, pages: geometry, stamps })
    const marks = await readMarks(stamped, 1)

    for (const stamp of stamps) {
      const box = expectedBox(stamp.field, geometry[0])
      const inside = marksTouching(marks, box)
      expect(inside.length, `${stamp.value.kind} has drawn content in its box`).toBeGreaterThan(0)
      expect(marksOutside(inside, box), `${stamp.value.kind} stays inside its box`).toEqual([])
    }
    // Nothing drawn anywhere except in those three boxes.
    const boxes = stamps.map((s) => expectedBox(s.field, geometry[0]))
    const stray = marks.filter((m) => !boxes.some((b) => marksOutside([m], b).length === 0))
    expect(stray).toEqual([])

    const text = marks.find((m) => m.kind === 'text')
    expect(text?.text).toBe('Alice Example')
    // The image keeps its 6:1 shape.
    const image = marks.find((m) => m.kind === 'image')
    expect(image).toBeDefined()
    if (image) {
      const w = image.box.x1 - image.box.x0
      const h = image.box.y1 - image.box.y0
      expect(w / h).toBeCloseTo(6, 1)
    }
  })

  it('draws a typed signature in the handwriting font inside its box', async () => {
    const { pdf, geometry } = await makeFixturePdf([spec])
    const stamped = await stampFields({
      pdf,
      pages: geometry,
      stamps: [{ field: SIGNATURE_FIELD, value: { kind: 'typed_signature', name: 'Alice Example' } }],
    })
    const marks = await readMarks(stamped, 1)
    const box = expectedBox(SIGNATURE_FIELD, geometry[0])
    expect(marks.length).toBeGreaterThan(0)
    // A script font's ink is not the font's own metrics, so the probe's ink model gets 1.5 pt.
    expect(marksOutside(marks, box, 1.5)).toEqual([])
    expect(marks[0].text).toBe('Alice Example')
    // The embedded font is the handwriting font, not Helvetica.
    expect(await baseFonts(stamped)).toContain('Allura')
  })

  it('embeds the whole handwriting font, because a subset of it drew only one letter of a name (seen in a render, 4 December 2026)', async () => {
    const { pdf, geometry } = await makeFixturePdf([spec])
    const stamped = await stampFields({
      pdf,
      pages: geometry,
      stamps: [{ field: SIGNATURE_FIELD, value: { kind: 'typed_signature', name: 'Tom Baker' } }],
    })
    expect(await largestDecodedStream(stamped)).toBeGreaterThanOrEqual(SIGNATURE_FONT_EXPECTED_BYTES)
  })
})

describe('stampFields text fitting', () => {
  it('shrinks long text to fit and never leaves the box', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    const field: PlacedField = { page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.03 }
    const text = 'A very long company name that cannot possibly fit on one line of this small box Limited'
    const stamped = await stampFields({ pdf, pages: geometry, stamps: [{ field, value: { kind: 'text', text } }] })
    const marks = await readMarks(stamped, 1)
    const box = expectedBox(field, geometry[0])
    expect(marks.length).toBeGreaterThan(0)
    expect(marksOutside(marks, box)).toEqual([])
    expect(marks[0].text?.endsWith('...')).toBe(true)
  })

  it('shrinks a moderately long name rather than clipping it', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    const field: PlacedField = { page: 1, x: 0.1, y: 0.1, width: 0.25, height: 0.04 }
    const stamped = await stampFields({ pdf, pages: geometry, stamps: [{ field, value: { kind: 'text', text: 'Bartholomew Featherstonehaugh' } }] })
    const marks = await readMarks(stamped, 1)
    expect(marks[0].text).toBe('Bartholomew Featherstonehaugh')
    expect(marksOutside(marks, expectedBox(field, geometry[0]))).toEqual([])
  })

  it('wraps a registered address over several lines inside its box', async () => {
    const { pdf, geometry } = await makeFixturePdf([{ rotate: 90 }])
    const field: PlacedField = { page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.08, label: 'Registered address' }
    const text = '12 High Street, Stanwell Moor, Staines-upon-Thames, Surrey, TW19 6AA, United Kingdom'
    const stamped = await stampFields({ pdf, pages: geometry, stamps: [{ field, value: { kind: 'text', text } }] })
    const marks = (await readMarks(stamped, 1)).filter((m) => m.kind === 'text')
    expect(marks.length).toBeGreaterThan(1)
    expect(marksOutside(marks, expectedBox(field, geometry[0]))).toEqual([])
    expect(marks.map((m) => m.text).join(' ')).toContain('TW19 6AA')
  })

  it('replaces a curly apostrophe with a straight one', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    const stamped = await stampFields({
      pdf,
      pages: geometry,
      stamps: [{ field: FIELD, value: { kind: 'text', text: 'O' + String.fromCharCode(0x2019) + 'Brien' } }],
    })
    const marks = await readMarks(stamped, 1)
    expect(marks[0].text).toBe("O'Brien")
  })

  it.each([
    ["O'Brien", String.fromCharCode(0x2019)],
    ['Zo' + String.fromCharCode(0xeb) + ' M' + String.fromCharCode(0xfc) + 'ller', ''],
    ['Pe' + String.fromCharCode(0xf1) + 'a Mu' + String.fromCharCode(0xf1) + 'oz', ''],
    ['Se' + String.fromCharCode(0xe1) + 'n Ó Brían', ''],
  ])('draws %s in print and in the handwriting font without throwing', async (name) => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    const stamped = await stampFields({
      pdf,
      pages: geometry,
      stamps: [
        { field: FIELD, value: { kind: 'text', text: name } },
        { field: SIGNATURE_FIELD, value: { kind: 'typed_signature', name } },
      ],
    })
    const marks = await readMarks(stamped, 1)
    expect(marks.filter((m) => m.kind === 'text').length).toBe(2)
    expect(marksOutside(marksTouching(marks, expectedBox(SIGNATURE_FIELD, geometry[0])), expectedBox(SIGNATURE_FIELD, geometry[0]))).toEqual([])
  })

  it('keeps the plain letters of a character the font lacks and never drops the name', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    const stamped = await stampFields({
      pdf,
      pages: geometry,
      stamps: [{ field: FIELD, value: { kind: 'text', text: 'Lukasz Łukasiewicz' } }],
    })
    const marks = await readMarks(stamped, 1)
    expect(marks[0].text?.startsWith('Lukasz ')).toBe(true)
    expect(marks[0].text?.length).toBe('Lukasz Lukasiewicz'.length)
  })
})

describe('stampFields draws nothing it should not', () => {
  it('draws no tick for an unticked box and nothing for empty text', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    const stamped = await stampFields({
      pdf,
      pages: geometry,
      stamps: [
        { field: TICK_FIELD, value: { kind: 'tick', ticked: false } },
        { field: FIELD, value: { kind: 'text', text: '   ' } },
      ],
    })
    expect(await readMarks(stamped, 1)).toEqual([])
  })

  it('outlines fields without writing in them', async () => {
    const { pdf, geometry } = await makeFixturePdf([{ rotate: 270 }])
    const stamped = await stampFields({ pdf, pages: geometry, stamps: [], outlines: [SIGNATURE_FIELD] })
    const marks = await readMarks(stamped, 1)
    const box = expectedBox(SIGNATURE_FIELD, geometry[0])
    expect(marks.length).toBeGreaterThan(0)
    expect(marks.every((m) => m.kind === 'path')).toBe(true)
    expect(marksOutside(marks, box, 1.2)).toEqual([])
  })

  it('stamps the right page of a several page document', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}, { rotate: 90 }, {}])
    const stamped = await stampFields({
      pdf,
      pages: geometry,
      stamps: [{ field: { ...FIELD, page: 2 }, value: { kind: 'text', text: 'Page two' } }],
    })
    expect(await readMarks(stamped, 1)).toEqual([])
    expect((await readMarks(stamped, 2)).length).toBe(1)
    expect(await readMarks(stamped, 3)).toEqual([])
    expect((await PDFDocument.load(stamped)).getPageCount()).toBe(3)
  })

  it('leaves the same bytes for the same input', async () => {
    const { pdf, geometry } = await makeFixturePdf([{ rotate: 90 }])
    const stamps: Stamp[] = [
      { field: FIELD, value: { kind: 'text', text: 'Alice' } },
      { field: TICK_FIELD, value: { kind: 'tick', ticked: true } },
    ]
    const a = await stampFields({ pdf, pages: geometry, stamps })
    const b = await stampFields({ pdf, pages: geometry, stamps })
    expect(a.equals(b)).toBe(true)
  })
})

describe('stampFields fails closed', () => {
  it('refuses a field on a page that is not there', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    await expect(
      stampFields({ pdf, pages: geometry, stamps: [{ field: { ...FIELD, page: 2 }, value: { kind: 'text', text: 'x' } }] })
    ).rejects.toThrow(/page 2/)
  })

  it('refuses geometry that is not the page it was read from', async () => {
    const { pdf, geometry } = await makeFixturePdf([{ rotate: 90 }])
    await expect(
      stampFields({ pdf, pages: [{ ...geometry[0], rotation: 0 }], stamps: [{ field: FIELD, value: { kind: 'text', text: 'x' } }] })
    ).rejects.toThrow(/not the page/)
  })

  it('refuses a page count that differs from the geometry', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}, {}])
    await expect(stampFields({ pdf, pages: [geometry[0]], stamps: [] })).rejects.toThrow(/2 pages/)
  })

  it('refuses a signature image that is not a PNG', async () => {
    const { pdf, geometry } = await makeFixturePdf([{}])
    await expect(
      stampFields({ pdf, pages: geometry, stamps: [{ field: SIGNATURE_FIELD, value: { kind: 'image', png: Buffer.from('not an image') } }] })
    ).rejects.toThrow(/signature image/)
  })

  it('refuses bytes that are not a PDF', async () => {
    await expect(stampFields({ pdf: Buffer.from('nope'), pages: [], stamps: [] })).rejects.toThrow(/could not be read/)
  })
})
