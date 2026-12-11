import { signatureSlot } from '../signature-slots'
import type { SigningPartyRole } from '../types'
import { ALCOHOL_SALES_AUTHORISATION_TITLE } from '../staff-handbook-wording'
import { DPS_SIGNATORY_LINE } from '../dps'
import { ALCOHOL_SALES_AUTHORISATION_MARKDOWN } from './alcohol-sales-authorisation-text'
import {
  esc,
  fillPlaceholders,
  packSheets,
  pointBlock,
  renderDocument,
  sectionHeadingBlock,
  type LayoutBlock,
} from './staff-document-layout'
import { parseStaffText } from './staff-text-parser'

/**
 * The alcohol sales authorisation as print-ready A4 HTML: the worker and the Designated Premises
 * Supervisor each sign. The wording is held in alcohol-sales-authorisation-text.ts with
 * {{workerName}} and {{date}} placeholders. A line starting "Signed (worker):" or "Signed (DPS):"
 * becomes that party's signature slot; if the text has neither, a signature block is added at the
 * end. Pure: no database, no browser.
 */

export const ALCOHOL_SLOT_COMPANY = 'alcohol-authorisation:company'
export const ALCOHOL_SLOT_WORKER = 'alcohol-authorisation:worker'

export const ALCOHOL_SLOTS: Record<string, SigningPartyRole> = {
  [ALCOHOL_SLOT_COMPANY]: 'company',
  [ALCOHOL_SLOT_WORKER]: 'worker',
}

export { ALCOHOL_SALES_AUTHORISATION_TITLE }

export interface AlcoholAuthorisationData {
  year: string
  initials: string
  /** The date it is issued, already formatted for reading. */
  date: string
  workerName: string
  logoUrl: string
}

function card(heading: string, sub: string, slot: string): string {
  return `<div class="sign-card" style="margin:1.6mm 0 3mm;">
    <p class="sign-card-h">${esc(heading)}</p>
    <p class="sign-card-sub">${esc(sub)}</p>
    ${signatureSlot(slot)}
  </div>`
}

export function generateAlcoholAuthorisationHTML(
  data: AlcoholAuthorisationData,
  markdown: string = ALCOHOL_SALES_AUTHORISATION_MARKDOWN
): string {
  const filled = fillPlaceholders(markdown, { workerName: data.workerName, date: data.date })
  const parsed = parseStaffText(filled)
  if (parsed.sections.length === 0) throw new Error('The alcohol sales authorisation text has no sections.')

  // Lines before the first heading: the worker and date lines are kept on the cover; the title,
  // company address and "Draft" lines are not printed (the sheet header and footer carry them).
  const keptPreamble = parsed.preamble.filter((line) => /^(Worker|Date):/i.test(line))
  const cover: LayoutBlock = {
    html: `
<p class="cover-kicker">Selling and supplying alcohol at The Anchor</p>
<h1 class="cover-title">${esc(ALCOHOL_SALES_AUTHORISATION_TITLE)}</h1>
${keptPreamble.map((line) => `<p class="lead">${esc(line)}</p>`).join('\n')}`,
    height: 44 + keptPreamble.length * 6,
  }

  let workerPlaced = false
  let companyPlaced = false
  const blocks: LayoutBlock[] = [cover]
  for (const section of parsed.sections) {
    blocks.push(sectionHeadingBlock(section))
    for (const point of section.points) {
      const worker = /^Signed \(worker\):/i.test(point.text)
      const dps = /^Signed \(DPS\):/i.test(point.text)
      if (!point.label && worker && !workerPlaced) {
        workerPlaced = true
        blocks.push({ html: card('Signed by the worker', data.workerName, ALCOHOL_SLOT_WORKER), height: 50 })
      } else if (!point.label && dps && !companyPlaced) {
        companyPlaced = true
        blocks.push({ html: card('Signed for the business', DPS_SIGNATORY_LINE, ALCOHOL_SLOT_COMPANY), height: 50 })
      } else {
        blocks.push(pointBlock(point))
      }
    }
  }
  if (!workerPlaced || !companyPlaced) {
    blocks.push({
      html: `<p class="section-label" style="margin-top:6mm;">Signatures</p>
<div class="sign-grid">
  ${companyPlaced ? '' : card('Signed for the business', DPS_SIGNATORY_LINE, ALCOHOL_SLOT_COMPANY)}
  ${workerPlaced ? '' : card('Signed by the worker', data.workerName, ALCOHOL_SLOT_WORKER)}
</div>`,
      height: 80,
    })
  }

  return renderDocument(
    { title: ALCOHOL_SALES_AUTHORISATION_TITLE, ref: `ANC/ASA/${data.year}/${data.initials}`, logo: data.logoUrl },
    packSheets(blocks)
  )
}
