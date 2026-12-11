import { signatureSlot } from '../signature-slots'
import type { SigningPartyRole } from '../types'
import { STAFF_HANDBOOK_TITLE } from '../staff-handbook-wording'
import { STAFF_HANDBOOK_MARKDOWN, STAFF_PRIVACY_NOTICE_MARKDOWN } from './staff-handbook-text'
import {
  esc,
  packSheets,
  renderDocument,
  sectionBlocks,
  type LayoutBlock,
} from './staff-document-layout'
import { parseStaffText } from './staff-text-parser'

/**
 * "Staff handbook and privacy notice" as print-ready A4 HTML: Part 1 the handbook, then Part 2
 * the privacy notice, with one confirmation slot for the worker (acknowledge mode: no company
 * signature). The wording is held in staff-handbook-text.ts and parsed here, so it can be
 * replaced wholesale. Pure: no database, no browser. The loader is staff-handbook-source.ts.
 */

export const STAFF_HANDBOOK_SLOT_WORKER = 'staff-handbook:worker'

/** Which party fills which slot. */
export const STAFF_HANDBOOK_SLOTS: Record<string, SigningPartyRole> = {
  [STAFF_HANDBOOK_SLOT_WORKER]: 'worker',
}

/** The edition printed on the cover. */
export const STAFF_HANDBOOK_EDITION = 'December 2026'

export { STAFF_HANDBOOK_TITLE }

export interface StaffHandbookData {
  /** Year, for the reference ANC/HB/{year}/{initials}. */
  year: string
  initials: string
  workerName: string
  logoUrl: string
}

export function generateStaffHandbookHTML(
  data: StaffHandbookData,
  texts: { handbook: string; privacy: string } = { handbook: STAFF_HANDBOOK_MARKDOWN, privacy: STAFF_PRIVACY_NOTICE_MARKDOWN }
): string {
  const handbook = parseStaffText(texts.handbook)
  const privacy = parseStaffText(texts.privacy)
  // Fail closed: an empty part would be sent and signed as if it had been read.
  if (handbook.sections.length === 0) throw new Error('The staff handbook text has no sections.')
  if (privacy.sections.length === 0) throw new Error('The privacy notice text has no sections.')

  const worker = esc(data.workerName)
  const cover: LayoutBlock = {
    html: `
<p class="cover-kicker">For everyone who works at The Anchor</p>
<h1 class="cover-title">${esc(STAFF_HANDBOOK_TITLE)}</h1>
<p class="lead"><b>Edition ${esc(STAFF_HANDBOOK_EDITION)}.</b> Prepared for <b>${worker}</b>.</p>
<p class="lead">Part 1 is the staff handbook. Part 2 is the staff privacy notice.</p>
<p class="section-label">Part 1: Staff handbook</p>`,
    height: 62,
  }
  const partTwo: LayoutBlock = {
    html: '<p class="section-label">Part 2: Staff privacy notice</p>',
    height: 10,
    keepWithNext: true,
    pageBreakBefore: true,
  }
  const confirmation: LayoutBlock = {
    html: `
<p class="section-label" style="margin-top:6mm;">Confirmation</p>
<p class="sign-intro">By confirming below, you confirm that you have read and understood the staff handbook (Part 1) and that you have read the privacy notice (Part 2), edition ${esc(STAFF_HANDBOOK_EDITION)}. You can keep a copy for your records.</p>
<div class="sign-grid single">
  <div class="sign-card">
    <p class="sign-card-h">Confirmed by the worker</p>
    <p class="sign-card-sub">${worker}</p>
    ${signatureSlot(STAFF_HANDBOOK_SLOT_WORKER)}
  </div>
</div>`,
    height: 78,
  }

  const blocks = [cover, ...sectionBlocks(handbook.sections), partTwo, ...sectionBlocks(privacy.sections), confirmation]
  const bodies = packSheets(blocks)
  return renderDocument(
    { title: STAFF_HANDBOOK_TITLE, ref: `ANC/HB/${data.year}/${data.initials}`, logo: data.logoUrl },
    bodies
  )
}
