import { formatDateInLondon } from '@/lib/dateUtils'
import { signatureSlot } from '../signature-slots'
import { PAY_CHANGE_NOTICE_TITLE, PAY_CHANGE_REASON_TEXT, type PayChangeReason } from '../pay-change-notice-wording'
import type { SigningPartyRole } from '../types'
import { esc, packSheets, renderDocument, type LayoutBlock } from './staff-document-layout'

/**
 * "Notice of a change to your rate of pay" as print-ready A4 HTML, in the same staff document
 * look as the handbook. One page: the old hourly rate, the new one, the date it starts, and that
 * everything else in the worker's agreement is unchanged. Acknowledge mode: the worker confirms
 * they have read it and the business does not sign. Pure: no database, no browser.
 */

export const PAY_NOTICE_SLOT_WORKER = 'pay-change-notice:worker'

export const PAY_NOTICE_SLOTS: Record<string, SigningPartyRole> = {
  [PAY_NOTICE_SLOT_WORKER]: 'worker',
}

export { PAY_CHANGE_NOTICE_TITLE }

export interface PayChangeNoticeData {
  year: string
  initials: string
  workerName: string
  /** Hourly rates in pounds. Both must be known and above zero: the notice is never built from a guess. */
  oldRate: number
  newRate: number
  /** The London date the new rate starts, ISO `YYYY-MM-DD`. */
  effectiveDate: string
  reason: PayChangeReason
  logoUrl: string
}

/** "£12.71". A rate that is missing, not a number or not above zero stops the build. */
export function formatHourlyRate(rate: number): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    throw new Error(`The pay change notice needs a real hourly rate, not ${String(rate)}.`)
  }
  return `£${rate.toFixed(2)}`
}

export function generatePayChangeNoticeHTML(data: PayChangeNoticeData): string {
  if (!data.workerName.trim()) throw new Error('The pay change notice needs the worker\'s name.')
  const oldRate = formatHourlyRate(data.oldRate)
  const newRate = formatHourlyRate(data.newRate)
  if (oldRate === newRate) throw new Error('The pay change notice is only for a rate that has changed.')
  const effective = formatDateInLondon(data.effectiveDate, { day: 'numeric', month: 'long', year: 'numeric' })
  if (!effective || /invalid|nan|undefined/i.test(effective)) {
    throw new Error(`The pay change notice needs a real start date, not ${data.effectiveDate}.`)
  }
  const worker = esc(data.workerName)

  const body: LayoutBlock = {
    html: `
<p class="cover-kicker">Your pay at The Anchor</p>
<h1 class="cover-title">${esc(PAY_CHANGE_NOTICE_TITLE)}</h1>
<p class="lead">Prepared for <b>${worker}</b>.</p>
<p class="section-label">What is changing</p>
<p class="lead">${esc(PAY_CHANGE_REASON_TEXT[data.reason])}</p>
<p class="lead">Your hourly rate changes from <b>${esc(oldRate)}</b> to <b>${esc(newRate)}</b>, from <b>${esc(effective)}</b>.</p>
<p class="section-label">What is not changing</p>
<p class="lead">Everything else in your staff agreement is unchanged. This notice changes your hourly rate and nothing else.</p>
<p class="lead">If anything here looks wrong, tell your manager before ${esc(effective)}.</p>
<p class="section-label" style="margin-top:6mm;">Confirmation</p>
<p class="sign-intro">This is a notice, not a request for your agreement. By confirming below, you confirm that you have read it. You can keep a copy for your records.</p>
<div class="sign-grid single">
  <div class="sign-card">
    <p class="sign-card-h">Read by the worker</p>
    <p class="sign-card-sub">${worker}</p>
    ${signatureSlot(PAY_NOTICE_SLOT_WORKER)}
  </div>
</div>`,
    height: 190,
  }
  return renderDocument(
    { title: PAY_CHANGE_NOTICE_TITLE, ref: `ANC/PAY/${data.year}/${data.initials}`, logo: data.logoUrl },
    packSheets([body])
  )
}
