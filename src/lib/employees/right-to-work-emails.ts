import { STAFF } from '@/lib/brand/palette'
import { formatDateInLondon } from '@/lib/dateUtils'
import { escapeHtml } from '@/lib/email/escape-html'
import type { RightToWorkWarningDay } from './right-to-work'

/**
 * The two right to work emails to the manager inbox (owner decision, 12 December 2026). Pure
 * builders: they return subject, text and HTML and send nothing, so each is rendered with fixture
 * data in a test under London and UTC before it reaches a person.
 *
 * Names, dates and a link to each employee page only. Never a document reference or any other
 * detail from the record: the link takes the manager to the page, which is behind the sign-in.
 */

export interface RightToWorkEmail {
  subject: string
  text: string
  html: string
}

export type MissingReason = 'no_record' | 'no_method' | 'expired'

export interface MissingCheckItem {
  employeeId: string
  name: string
  reason: MissingReason
  /** The London date the document expired, for `expired`. */
  expiredOn?: string
  /** True when they are already refused rota shifts and clock-in (a new starter, or the switch is on). */
  blocked: boolean
}

export interface ExpiryWarningItem {
  employeeId: string
  name: string
  /** London date the document expires. */
  expiresOn: string
  /** Whole days from today; 0 on the day itself. */
  daysLeft: number
  /** The threshold this warning is for. */
  threshold: RightToWorkWarningDay
}

const FONT = 'font-family:Arial,Helvetica,sans-serif'

/** "Tuesday 5 January 2027", on the London calendar. */
export function formatRightToWorkDate(isoDate: string): string {
  // Midday UTC is the same calendar date in London in every season, so the zone cannot move it.
  const day = formatDateInLondon(`${isoDate}T12:00:00Z`, { weekday: 'long', day: 'numeric', month: 'long' })
  return `${day} ${isoDate.slice(0, 4)}`
}

function employeeLink(appUrl: string, employeeId: string): string {
  return `${appUrl.replace(/\/+$/, '')}/employees/${employeeId}`
}

function reasonText(item: MissingCheckItem): string {
  if (item.reason === 'expired') {
    return item.expiredOn ? `right to work expired on ${formatRightToWorkDate(item.expiredOn)}` : 'right to work expired'
  }
  if (item.reason === 'no_method') return 'a right to work record exists but no check method is recorded'
  return 'no right to work check recorded'
}

function daysText(item: ExpiryWarningItem): string {
  if (item.daysLeft <= 0) return 'expires today'
  return item.daysLeft === 1 ? 'expires tomorrow' : `expires in ${item.daysLeft} days`
}

function layout(heading: string, intro: string, rows: string[], appUrl: string): string {
  const list = rows.map((row) => `<li style="margin:0 0 10px;font-size:15px;line-height:1.5">${row}</li>`).join('\n')
  return `<div style="${FONT};max-width:600px;margin:0 auto;padding:16px;color:${STAFF.text}">
<h2 style="margin:0 0 12px;font-size:18px">${escapeHtml(heading)}</h2>
<p style="margin:0 0 14px;font-size:15px;line-height:1.5">${escapeHtml(intro)}</p>
<ul style="margin:0 0 14px;padding-left:20px">
${list}
</ul>
<p style="margin:0;font-size:13px;line-height:1.5;color:${STAFF.textMuted}">Record a check on the employee page: ${escapeHtml(appUrl.replace(/\/+$/, ''))}/employees</p>
</div>`
}

/** The daily list of current staff with no valid recorded check. Build it only when non-empty. */
export function buildMissingChecksEmail(input: { items: readonly MissingCheckItem[]; today: string; appUrl: string }): RightToWorkEmail {
  const items = [...input.items].sort((a, b) => a.name.localeCompare(b.name))
  const count = items.length
  const subject = count === 1 ? 'Right to work: 1 member of staff has no valid check recorded' : `Right to work: ${count} members of staff have no valid check recorded`
  const intro = `As of ${formatRightToWorkDate(input.today)}, these current staff have no valid right to work check recorded. Anyone marked "cannot be rostered" is already refused rota shifts and clock-in until it is.`

  const textRows = items.map((item) => {
    const flag = item.blocked ? ' (cannot be rostered or clock in)' : ''
    return `- ${item.name}: ${reasonText(item)}${flag}\n  ${employeeLink(input.appUrl, item.employeeId)}`
  })
  const htmlRows = items.map((item) => {
    const flag = item.blocked ? ' <strong>(cannot be rostered or clock in)</strong>' : ''
    const link = employeeLink(input.appUrl, item.employeeId)
    return `<a href="${escapeHtml(link)}">${escapeHtml(item.name)}</a>: ${escapeHtml(reasonText(item))}${flag}`
  })

  return {
    subject,
    text: `${intro}\n\n${textRows.join('\n')}\n\nRecord a check on the employee page.`,
    html: layout('Right to work checks to record', intro, htmlRows, input.appUrl),
  }
}

/** Expiry warnings (60, 30, 7 days and the day itself), batched into one email. */
export function buildExpiryWarningsEmail(input: { items: readonly ExpiryWarningItem[]; today: string; appUrl: string }): RightToWorkEmail {
  const items = [...input.items].sort((a, b) => a.daysLeft - b.daysLeft || a.name.localeCompare(b.name))
  const count = items.length
  const soonest = items[0]
  const subject =
    count === 1
      ? `Right to work: ${soonest.name}'s permission ${daysText(soonest)}`
      : `Right to work: ${count} permissions to work are about to run out`
  const intro = `As of ${formatRightToWorkDate(input.today)}, these time-limited right to work documents are about to run out. Check them again before the date and record the new check.`

  const textRows = items.map(
    (item) => `- ${item.name}: ${daysText(item)} (${formatRightToWorkDate(item.expiresOn)})\n  ${employeeLink(input.appUrl, item.employeeId)}`,
  )
  const htmlRows = items.map((item) => {
    const link = employeeLink(input.appUrl, item.employeeId)
    return `<a href="${escapeHtml(link)}">${escapeHtml(item.name)}</a>: ${escapeHtml(daysText(item))} (${escapeHtml(formatRightToWorkDate(item.expiresOn))})`
  })

  return {
    subject,
    text: `${intro}\n\n${textRows.join('\n')}\n\nRecord the new check on the employee page.`,
    html: layout('Right to work documents running out', intro, htmlRows, input.appUrl),
  }
}
