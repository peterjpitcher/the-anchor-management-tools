// @vitest-environment node
// The staff handbook, privacy notice and alcohol sales authorisation documents: the held text is
// parsed and printed in full, numbered from the text, with the slots each kind needs, and no
// em dash or marker left behind. Pure: nothing here reads the database or starts a browser.
import { describe, expect, it } from 'vitest'
import {
  ALCOHOL_SLOT_COMPANY,
  ALCOHOL_SLOT_WORKER,
  ALCOHOL_SLOTS,
  generateAlcoholAuthorisationHTML,
} from '@/lib/signing/documents/alcohol-sales-authorisation'
import { ALCOHOL_SALES_AUTHORISATION_MARKDOWN } from '@/lib/signing/documents/alcohol-sales-authorisation-text'
import { STAFF_HANDBOOK_SLOT_WORKER, STAFF_HANDBOOK_SLOTS, generateStaffHandbookHTML } from '@/lib/signing/documents/staff-handbook'
import { STAFF_HANDBOOK_MARKDOWN, STAFF_PRIVACY_NOTICE_MARKDOWN } from '@/lib/signing/documents/staff-handbook-text'
import { packSheets, SHEET_BODY_BUDGET_MM, type LayoutBlock } from '@/lib/signing/documents/staff-document-layout'
import { parseStaffText } from '@/lib/signing/documents/staff-text-parser'
import { findSignatureSlots } from '@/lib/signing/signature-slots'
import { buildAgreedText, buildCompanyAgreedText } from '@/lib/signing/agreement-text'

const EM_DASH = String.fromCharCode(0x2014)
const LOGO = 'data:image/png;base64,T0o='
const WORKER = { year: '2026', initials: 'SO', workerName: "Sam O'Brien", logoUrl: LOGO }

function plain(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&middot;/g, '.').replace(/\s+/g, ' ')
}
function sheetCount(html: string): number {
  return html.split('<section class="sheet"').length - 1
}

describe('the text parser', () => {
  it('reads headings and points, skips a leading title, and keeps the preamble apart', () => {
    const parsed = parseStaffText('# Title\n\nSome intro\n\n## 1. First\n\n1.1 One.\n\n1.2 Two.\n\n## 2. Second\n\n2.1 Three.\n')
    expect(parsed.title).toBe('Title')
    expect(parsed.preamble).toEqual(['Some intro'])
    expect(parsed.sections.map((section) => [section.number, section.title, section.points.map((point) => point.label)])).toEqual([
      ['1', 'First', ['1.1', '1.2']],
      ['2', 'Second', ['2.1']],
    ])
  })

  it('never drops a line it does not recognise: it becomes an unlabelled paragraph, and indented text continues a point', () => {
    const parsed = parseStaffText('## 1. A\n\n1.1 Start\n   carried on\n\nStray line\n\n- a bullet\n')
    expect(parsed.sections[0].points).toEqual([
      { label: '1.1', text: 'Start carried on' },
      { label: null, text: 'Stray line' },
      { label: null, text: 'a bullet', bullet: true },
    ])
  })

  it('parses the seeded handbook (21 sections), privacy notice (11) and authorisation, every point kept', () => {
    const handbook = parseStaffText(STAFF_HANDBOOK_MARKDOWN)
    const privacy = parseStaffText(STAFF_PRIVACY_NOTICE_MARKDOWN)
    expect(handbook.sections).toHaveLength(21)
    expect(privacy.sections).toHaveLength(11)
    for (const [markdown, parsed] of [[STAFF_HANDBOOK_MARKDOWN, handbook], [STAFF_PRIVACY_NOTICE_MARKDOWN, privacy]] as const) {
      const expected = markdown.split('\n').filter((line) => /^\d+\.\d+ /.test(line)).length
      expect(parsed.sections.flatMap((section) => section.points).filter((point) => point.label).length).toBe(expected)
    }
    expect(parseStaffText(ALCOHOL_SALES_AUTHORISATION_MARKDOWN).sections.length).toBeGreaterThanOrEqual(5)
  })
})

describe('packing onto sheets', () => {
  const block = (height: number, extra: Partial<LayoutBlock> = {}): LayoutBlock => ({ html: `<p>${height}</p>`, height, ...extra })

  it('starts a new sheet when the next block would overflow, and never leaves a heading last', () => {
    const sheets = packSheets([block(100), block(100), block(10, { keepWithNext: true }), block(50)], SHEET_BODY_BUDGET_MM)
    expect(sheets).toHaveLength(2)
    expect(sheets[1]).toContain('<p>10</p>')
    expect(sheets[1]).toContain('<p>50</p>')
  })

  it('honours a forced page break', () => {
    expect(packSheets([block(10), block(10, { pageBreakBefore: true })])).toHaveLength(2)
  })
})

describe('staff handbook and privacy notice document', () => {
  const html = generateStaffHandbookHTML(WORKER)
  const text = plain(html)

  it('has the title, reference, edition and the worker name', () => {
    expect(text).toContain('Staff handbook and privacy notice')
    expect(html).toContain('ANC/HB/2026/SO')
    expect(text).toContain('Edition December 2026')
    expect(text).toContain("Prepared for Sam O'Brien")
    expect(text).toContain('Part 1: Staff handbook')
    expect(text).toContain('Part 2: Staff privacy notice')
  })

  it('prints every point of both parts, numbered as in the text', () => {
    const all = [STAFF_HANDBOOK_MARKDOWN, STAFF_PRIVACY_NOTICE_MARKDOWN].flatMap((markdown) =>
      markdown.split('\n').filter((line) => /^\d+\.\d+ /.test(line))
    )
    expect(all.length).toBeGreaterThan(200)
    for (const line of all) {
      const [label, ...rest] = line.split(' ')
      const body = rest.join(' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
      expect(html.includes(`<span class="pn">${label}</span>${body.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')}</p>`), label).toBe(true)
    }
  })

  it('carries key phrases from each part', () => {
    expect(text).toContain('Billy Summers: 07956 315214')
    expect(text).toContain("Information Commissioner's Office")
  })

  it('goes on sheets without a repeated number: Part 2 starts its own sheet', () => {
    const part2 = html.indexOf('Part 2: Staff privacy notice')
    expect(html.lastIndexOf('<section class="sheet"', part2)).toBeGreaterThan(html.indexOf('Part 1: Staff handbook'))
    expect(html.slice(html.lastIndexOf('<section class="sheet"', part2), part2)).not.toContain('class="pt"')
    expect(sheetCount(html)).toBeGreaterThanOrEqual(8)
    expect(sheetCount(html)).toBeLessThanOrEqual(14)
    expect(html).toContain(`Page <b>${sheetCount(html)}</b> of <b>${sheetCount(html)}</b>`)
  })

  it('has exactly one slot, the worker, and none for the business', () => {
    expect(STAFF_HANDBOOK_SLOTS).toEqual({ [STAFF_HANDBOOK_SLOT_WORKER]: 'worker' })
    expect(findSignatureSlots(html)).toEqual([STAFF_HANDBOOK_SLOT_WORKER])
    expect(text).toContain('you have read and understood the staff handbook (Part 1) and that you have read the privacy notice (Part 2)')
  })

  it('never contains an em dash, a marker or a placeholder, and escapes the worker', () => {
    expect(html.includes(EM_DASH)).toBe(false)
    expect(html).not.toMatch(/\[\[TO CONFIRM|\{\{|undefined|NaN|Invalid Date|Draft/)
    expect(generateStaffHandbookHTML({ ...WORKER, workerName: '<script>x</script>' })).not.toContain('<script>x')
  })

  it('refuses a text with no sections rather than sending an empty handbook', () => {
    expect(() => generateStaffHandbookHTML(WORKER, { handbook: '# Nothing', privacy: STAFF_PRIVACY_NOTICE_MARKDOWN })).toThrow(/no sections/)
    expect(() => generateStaffHandbookHTML(WORKER, { handbook: STAFF_HANDBOOK_MARKDOWN, privacy: '' })).toThrow(/no sections/)
  })

  it('uses the worker confirmation words, and the standard check still passes them', () => {
    const agreed = buildAgreedText({ mode: 'acknowledge', title: 'Staff handbook and privacy notice', kind: 'staff_handbook', context: {} })
    expect(agreed).toBe('I confirm that I have read and understood the staff handbook, and that I have read the privacy notice.')
  })
})

describe('alcohol sales authorisation document', () => {
  const data = { ...WORKER, date: '11 December 2026' }
  const html = generateAlcoholAuthorisationHTML(data)
  const text = plain(html)

  it('fills the worker and date placeholders and leaves none behind', () => {
    expect(text).toContain("Worker: Sam O'Brien")
    expect(text).toContain('Date: 11 December 2026')
    expect(html).not.toMatch(/\{\{|\[\[TO CONFIRM|undefined|NaN|Invalid Date|Draft/)
    expect(html.includes(EM_DASH)).toBe(false)
    expect(html).toContain('ANC/ASA/2026/SO')
  })

  it('prints the conditions, the section for 16 and 17 year olds and the DPS', () => {
    expect(text).toContain('Never sell alcohol to anyone under 18.')
    expect(text).toContain('If you are 16 or 17')
    expect(text).toContain('Billy Summers, our Designated Premises Supervisor')
  })

  it('has the worker and company slots once each, the company block naming the DPS', () => {
    expect(ALCOHOL_SLOTS).toEqual({ [ALCOHOL_SLOT_COMPANY]: 'company', [ALCOHOL_SLOT_WORKER]: 'worker' })
    expect(findSignatureSlots(html).sort()).toEqual([ALCOHOL_SLOT_COMPANY, ALCOHOL_SLOT_WORKER].sort())
    for (const slot of Object.keys(ALCOHOL_SLOTS)) expect(html.split(`<!--signing-slot:${slot}-->`)).toHaveLength(2)
    expect(text).toContain('Billy Summers, Designated Premises Supervisor')
    expect(buildCompanyAgreedText({ title: 'Alcohol sales authorisation', kind: 'alcohol_sales_authorisation', context: {} })).toContain(
      'Billy Summers, Designated Premises Supervisor'
    )
  })

  it('adds a signature block when the text has no "Signed" lines, and fails on an unknown placeholder', () => {
    const bare = generateAlcoholAuthorisationHTML(data, '## 1. Only\n\n1.1 Hello {{workerName}}.\n')
    expect(findSignatureSlots(bare).sort()).toEqual([ALCOHOL_SLOT_COMPANY, ALCOHOL_SLOT_WORKER].sort())
    expect(() => generateAlcoholAuthorisationHTML(data, '## 1. Only\n\n1.1 Hello {{unknown}}.\n')).toThrow(/\{\{unknown\}\}/)
  })

  it('is the same for a 17 year old: the text itself has the section for them', () => {
    const young = plain(generateAlcoholAuthorisationHTML({ ...data, workerName: 'Jamie Lee' }))
    expect(young).toContain('If you are 16 or 17')
    expect(young).toContain('Jamie Lee')
  })
})
