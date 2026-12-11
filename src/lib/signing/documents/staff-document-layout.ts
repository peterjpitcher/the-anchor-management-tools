import { STAFF } from '@/lib/brand/palette'
import type { ParsedText, TextPoint, TextSection } from './staff-text-parser'

/**
 * The shared look and page-packing for the staff handbook and the alcohol sales authorisation:
 * the same sheet, header, footer and signature cards as the staff agreement and keyholder
 * agreement (src/lib/worker-agreement-template.ts), but the clauses are packed onto sheets by
 * measuring them, because this text is long and will be replaced wholesale. Numbers are printed
 * from the text itself, never from CSS counters, so a section that carries over a page keeps
 * its numbers. Pure: no database, no browser.
 */

export function esc(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Escaped text with `**bold**` made bold. */
export function rich(value: string): string {
  return esc(value).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
}

/** Fill {{name}} placeholders. A placeholder with no value stops the build: nothing prints a blank. */
export function fillPlaceholders(text: string, values: Record<string, string>): string {
  const filled = text.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (_match, key: string) => {
    if (!(key in values)) throw new Error(`The document text uses {{${key}}}, which has no value.`)
    return values[key]
  })
  return filled
}

export const STAFF_DOCUMENT_STYLE = `
  :root{
    --paper:${STAFF.surface};
    --ink:${STAFF.textStrong};
    --ink-soft:${STAFF.text};
    --ink-mute:${STAFF.textMuted};
    --rule:${STAFF.borderStrong};
    --font-display:'DM Serif Display', Georgia, serif;
    --font-body:'Outfit', system-ui, -apple-system, sans-serif;
  }
  *{ box-sizing:border-box; }
  html,body{ margin:0; padding:0; }
  body{ background:${STAFF.text}; font-family:var(--font-body); color:var(--ink); -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .stage{ display:flex; flex-direction:column; align-items:center; gap:10mm; padding:22px 0 70px; }

  .sheet{ width:210mm; height:297mm; background:var(--paper); padding:11mm 12mm; position:relative; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 16px 46px rgba(0,0,0,.42); }
  .sheet::after{ content:""; position:absolute; inset:5mm; border:1px solid var(--ink); pointer-events:none; z-index:1; }
  .sheet-inner{ position:relative; z-index:2; display:flex; flex-direction:column; height:100%; }

  .run-head{ display:flex; align-items:flex-end; justify-content:space-between; gap:8mm; padding-bottom:2.2mm; border-bottom:1px solid var(--ink); }
  .run-head-logo{ height:8mm; width:auto; display:block; }
  .run-head-meta{ text-align:right; line-height:1.3; }
  .doc-kind{ display:block; font-family:var(--font-display); font-size:13px; color:var(--ink); line-height:1.05; letter-spacing:-.01em; }
  .doc-ref{ display:block; font-size:8.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-mute); margin-top:1.2mm; }
  .doc-ref b{ color:var(--ink-soft); font-weight:600; }

  .body{ flex:1 1 auto; padding-top:3.6mm; min-height:0; }

  .cover-kicker{ font-weight:600; font-size:9px; letter-spacing:.22em; text-transform:uppercase; color:var(--ink-mute); margin:0 0 2.2mm; }
  .cover-title{ font-family:var(--font-display); font-weight:400; font-size:34px; line-height:1.03; color:var(--ink); letter-spacing:-.02em; margin:0 0 4mm; }
  .section-label{ font-weight:700; font-size:10px; letter-spacing:.2em; text-transform:uppercase; color:var(--ink); margin:0 0 2.6mm; padding-bottom:1.4mm; border-bottom:1px solid var(--rule); }
  .lead{ font-size:11.5px; line-height:1.5; color:var(--ink-soft); margin:0 0 3.6mm; }
  .lead b{ color:var(--ink); font-weight:600; }

  .sh{ position:relative; padding-left:8.5mm; font-weight:700; font-size:12px; color:var(--ink); margin:3.4mm 0 1.3mm; line-height:1.2; }
  .sh .hn{ position:absolute; left:0; top:0; width:7.5mm; font-weight:700; }
  .pt{ position:relative; padding-left:9.5mm; font-size:10.9px; line-height:1.4; color:var(--ink-soft); margin:0 0 1.2mm; }
  .pt .pn{ position:absolute; left:0; top:0; font-weight:600; color:var(--ink); }
  .pt.plain{ padding-left:8.5mm; }
  .pt b{ color:var(--ink); font-weight:600; }

  .sign-intro{ font-size:12px; line-height:1.5; color:var(--ink-soft); margin:0 0 5mm; }
  .sign-grid{ display:grid; grid-template-columns:1fr 1fr; gap:6mm; margin:0 0 5mm; }
  .sign-grid.single{ grid-template-columns:1fr; max-width:92mm; }
  .sign-card{ border:1px solid var(--ink); padding:4.6mm 4.8mm 3.6mm; break-inside:avoid; }
  .sign-card-h{ font-weight:700; font-size:9.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink); margin:0 0 1.4mm; line-height:1.35; }
  .sign-card-sub{ font-size:10.5px; color:var(--ink-mute); line-height:1.4; margin:0 0 5mm; min-height:7mm; }

  .run-foot{ margin-top:auto; padding-top:2.4mm; border-top:1px solid var(--ink); display:flex; align-items:center; justify-content:space-between; gap:6mm; }
  .foot-reg{ font-size:8.5px; line-height:1.4; color:var(--ink-mute); max-width:130mm; margin:0; }
  .foot-reg b{ color:var(--ink-soft); font-weight:600; }
  .foot-page{ font-size:9px; letter-spacing:.06em; color:var(--ink-soft); white-space:nowrap; }
  .foot-page b{ color:var(--ink); font-weight:600; }

  @media print{
    @page{ size:A4 portrait; margin:0; }
    body{ background:${STAFF.surface}; }
    .stage{ display:block; padding:0; gap:0; }
    .sheet{ box-shadow:none; break-after:page; }
    .sheet:last-child{ break-after:auto; }
  }
`

/** Same as the worker agreement: the design owns the A4 page geometry. */
export const STAFF_DOCUMENT_PDF_OPTIONS = {
  format: 'A4',
  printBackground: true,
  preferCSSPageSize: true,
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
} as const

// ---------------------------------------------------------------------------
// Blocks and packing
// ---------------------------------------------------------------------------

export interface LayoutBlock {
  html: string
  /** Estimated height on the sheet, in mm. Err high: a sheet that overflows stops the send. */
  height: number
  /** Stays on the same sheet as the block after it (a heading with its first point). */
  keepWithNext?: boolean
  /** Starts a new sheet (the start of Part 2). */
  pageBreakBefore?: boolean
}

/**
 * Room for blocks on one sheet, in mm. A sheet's body is about 255mm tall; this leaves a margin
 * for the real text being longer than the estimate. Calibrated against a real render:
 * with the browser's own measure, every sheet of the seeded text keeps at least 29mm spare. The
 * real send also refuses a sheet that overflows (renderSigningPdf, refuseClippedSheets), so a
 * future text that does not fit stops the send with a message instead of clipping.
 */
export const SHEET_BODY_BUDGET_MM = 240
const CHARS_PER_LINE = 138
const LINE_MM = 4.1
const POINT_GAP_MM = 1.3

function plainLength(html: string): number {
  return html.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, 'x').length
}

/** Height of a paragraph of body text. */
export function estimateTextHeight(html: string): number {
  const lines = Math.max(1, Math.ceil(plainLength(html) / CHARS_PER_LINE))
  return lines * LINE_MM + POINT_GAP_MM
}

export function sectionHeadingBlock(section: Pick<TextSection, 'number' | 'title'>): LayoutBlock {
  const number = section.number ? `<span class="hn">${esc(section.number)}.</span>` : ''
  return {
    html: `<h2 class="sh">${number}${rich(section.title)}</h2>`,
    height: 3.4 + 1.3 + Math.max(1, Math.ceil(plainLength(section.title) / 80)) * 5,
    keepWithNext: true,
  }
}

export function pointBlock(point: TextPoint, transform: (text: string) => string = (text) => text): LayoutBlock {
  const text = transform(point.text)
  const label = point.label ?? (point.bullet ? '&bull;' : null)
  const body = rich(text)
  return {
    html: label
      ? `<p class="pt"><span class="pn">${point.label ? esc(label) : label}</span>${body}</p>`
      : `<p class="pt plain">${body}</p>`,
    height: estimateTextHeight(body),
  }
}

/** Every section as blocks, in order. */
export function sectionBlocks(
  sections: TextSection[],
  transform?: (text: string) => string
): LayoutBlock[] {
  const blocks: LayoutBlock[] = []
  for (const section of sections) {
    blocks.push(sectionHeadingBlock(section))
    for (const point of section.points) blocks.push(pointBlock(point, transform))
    // A heading with nothing under it still needs something to keep with.
    if (section.points.length === 0) blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], keepWithNext: false }
  }
  return blocks
}

/** Pack blocks onto sheets in order. A heading never ends a sheet. */
export function packSheets(blocks: LayoutBlock[], budget: number = SHEET_BODY_BUDGET_MM): string[] {
  // Chains of keepWithNext blocks move as one unit.
  const units: Array<{ html: string; height: number; pageBreakBefore: boolean }> = []
  let pending: LayoutBlock[] = []
  for (const block of blocks) {
    pending.push(block)
    if (!block.keepWithNext) {
      units.push({
        html: pending.map((item) => item.html).join('\n'),
        height: pending.reduce((sum, item) => sum + item.height, 0),
        pageBreakBefore: pending[0].pageBreakBefore === true,
      })
      pending = []
    }
  }
  if (pending.length > 0) {
    units.push({ html: pending.map((item) => item.html).join('\n'), height: pending.reduce((s, i) => s + i.height, 0), pageBreakBefore: pending[0].pageBreakBefore === true })
  }

  const sheets: string[][] = [[]]
  let used = 0
  for (const unit of units) {
    const current = sheets[sheets.length - 1]
    if (current.length > 0 && (unit.pageBreakBefore || used + unit.height > budget)) {
      sheets.push([])
      used = 0
    }
    sheets[sheets.length - 1].push(unit.html)
    used += unit.height
  }
  return sheets.map((sheet) => sheet.join('\n'))
}

// ---------------------------------------------------------------------------
// Sheet and document shell
// ---------------------------------------------------------------------------

export interface SheetFrame {
  title: string
  ref: string
  logo: string
}

function sheet(frame: SheetFrame, body: string, pageNo: number, total: number): string {
  return `
<section class="sheet" data-screen-label="Page ${pageNo}">
  <div class="sheet-inner">
    <header class="run-head">
      <img class="run-head-logo" src="${frame.logo}" alt="The Anchor">
      <div class="run-head-meta">
        <span class="doc-kind">${esc(frame.title)}</span>
        <span class="doc-ref">Ref <b>${esc(frame.ref)}</b></span>
      </div>
    </header>
    <div class="body">
${body}
    </div>
    <footer class="run-foot">
      <p class="foot-reg"><b>Orange Jelly Limited</b> trading as The Anchor &middot; The Anchor, Horton Road, Stanwell Moor Village, Surrey, TW19 6AQ &middot; Registered in England &amp; Wales no. 10537179 &middot; 01753 682707</p>
      <span class="foot-page">Page <b>${pageNo}</b> of <b>${total}</b></span>
    </footer>
  </div>
</section>`
}

export function renderDocument(frame: SheetFrame, bodies: string[]): string {
  const sheets = bodies.map((body, index) => sheet(frame, body, index + 1, bodies.length)).join('\n')
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(frame.title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=Outfit:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
<style>${STAFF_DOCUMENT_STYLE}</style>
</head>
<body>
<div class="stage">
${sheets}
</div>
</body>
</html>`
}

export type { ParsedText }
