import { formatDateInLondon } from '@/lib/dateUtils'
import { layout, voiceFor, type SigningEmail } from './emails'
import { escapeHtml } from './template-render'

/**
 * The emails the automatic staff documents send to the manager mailbox. Pure builders: they
 * return subject, text and HTML and send nothing, so each can be rendered with fixture data in a
 * test, and refused if it holds `undefined`, `NaN`, `Invalid Date` or a zero amount, before it
 * reaches a person. Staff only: never sent to the worker.
 */

function email(subject: string, lines: string[], button?: { label: string; url: string }): SigningEmail {
  const voice = voiceFor('staff')
  const text = [...lines, ...(button ? ['', `${button.label}:`, button.url] : [])].join('\n')
  return { subject, text, html: layout(voice, lines.filter(Boolean).map(escapeHtml), button) }
}

/** "12 December 2026" for an ISO date or instant. */
function day(value: string): string {
  return formatDateInLondon(value, { day: 'numeric', month: 'long', year: 'numeric' })
}

/** One thing standing in the way of a starter's documents, in words for a person. */
export interface NewStarterProblem {
  /** What could not go: "worker agreement", "48-hour week opt-out". */
  document: string
  /** What to do about it: "add the home address and post code on their record". */
  fix: string
  /**
   * False when the app cannot send it by itself even once the record is right (an under 18's
   * agreement needs a parent or guardian, which the record does not hold), so a manager sends it
   * from the Signing tab. Defaults to true.
   */
  retry?: boolean
}

export function buildNewStarterProblemsEmail(input: {
  employeeName: string
  problems: NewStarterProblem[]
  employeeUrl: string
  /** Why the documents are going: finished onboarding (the default), or turned 18 on this date. */
  occasion?: { kind: 'eighteenth_birthday'; date: string }
}): SigningEmail {
  const retries = input.problems.some((problem) => problem.retry !== false)
  const birthday = input.occasion?.kind === 'eighteenth_birthday'
  const lines = [
    birthday
      ? `${input.employeeName} turned 18 on ${day(input.occasion!.date)}, but not every document could be sent.`
      : `${input.employeeName} has finished onboarding, but not every document could be sent.`,
    '',
    ...input.problems.map(
      (problem) =>
        `- ${problem.document}: ${problem.fix} ${problem.retry === false || birthday ? '(Send it from their Signing tab.)' : '(The app sends it by itself the next morning once this is done.)'}`
    ),
    '',
    birthday
      ? 'The app only sends these on the day itself, so send anything still missing from their Signing tab.'
      : retries
        ? 'You will get this email again each morning while anything is still blocked, never more than one a day.'
        : 'You will get this email again each morning until it has been sent, never more than one a day.',
  ]
  return email(`Documents not sent: ${input.employeeName}`, lines, { label: 'Open their record', url: input.employeeUrl })
}

export interface OutstandingStaffDocument {
  person: string
  document: string
  /** ISO instant it was sent. */
  sentAt: string
  /** ISO instant of the last reminder, or null when none has gone. */
  lastReminderAt: string | null
  /** Where to open it. */
  url: string
}

export function buildOutstandingStaffDocumentsEmail(input: { documents: OutstandingStaffDocument[]; today: string }): SigningEmail {
  const count = input.documents.length
  const lines = [
    `${count} staff document${count === 1 ? ' is' : 's are'} still waiting to be signed or confirmed (${day(input.today)}).`,
    '',
    ...input.documents.map(
      (item) =>
        `- ${item.person}: ${item.document}. Sent ${day(item.sentAt)}; ${item.lastReminderAt ? `last reminder ${day(item.lastReminderAt)}` : 'no reminder yet'}. ${item.url}`
    ),
    '',
    'The app reminds people on the 3rd and 7th day and closes a request after 30 days. This list goes out every morning while anything is outstanding.',
  ]
  return email(`Staff documents outstanding: ${count}`, lines)
}

/** The 48-hour opt-out template is switched off or unfinished, so these people have not been offered it. */
export function buildOptOutTemplateOffEmail(input: { people: Array<{ name: string; url: string }>; templatesUrl: string }): SigningEmail {
  return email(
    `48-hour opt-out not offered: ${input.people.length}`,
    [
      'The 48-hour opt-out template is switched off, so these people have not been offered it:',
      '',
      ...input.people.map((person) => `- ${person.name}: ${person.url}`),
      '',
      'Finish the wording and switch the template on. The app then sends it to each of them on its next morning run, with nothing else to do. Until then this email goes out every morning.',
    ],
    { label: 'Open the signing templates', url: input.templatesUrl }
  )
}

/** A staff document expired unsigned, to the manager mailbox (the sender hears too). */
export function buildStaffDocumentExpiredEmail(input: { person: string; document: string; sentAt: string; employeeUrl: string }): SigningEmail {
  return email(
    `Not signed in time: ${input.document} (${input.person})`,
    [
      `${input.person} did not sign "${input.document}" in time, so it has expired. It was sent on ${day(input.sentAt)}.`,
      '',
      'Send it again from their Signing tab if it is still needed.',
    ],
    { label: 'Open their record', url: input.employeeUrl }
  )
}

export function buildPayRatesReminderEmail(input: { year: number; payRatesUrl: string; daysToGo: number; missingBands: string[] }): SigningEmail {
  const when =
    input.daysToGo > 0
      ? `The new rates start on 1 April ${input.year}, in ${input.daysToGo} day${input.daysToGo === 1 ? '' : 's'}.`
      : `The new rates were due to start on 1 April ${input.year}.`
  return email(
    `Enter the new pay rates before 1 April ${input.year}`,
    [
      `Hourly rates starting on 1 April ${input.year} have not been entered for: ${input.missingBands.join(', ')}. ${when}`,
      '',
      'Please enter them. Each worker then gets a written pay change notice automatically on the day their rate changes.',
      'This reminder goes out once a week until the rates are entered.',
    ],
    { label: 'Open the pay rates', url: input.payRatesUrl }
  )
}

/**
 * Throws if an email holds a value that should never reach a person. Used by the tests that
 * render each email with fixture data, and by the senders as a last check.
 */
export function assertCleanEmail(built: SigningEmail): void {
  for (const part of [built.subject, built.text, built.html]) {
    if (/\bundefined\b|\bNaN\b|Invalid Date|\bnull\b|\[object /.test(part)) {
      throw new Error(`A staff notice held a value that is not real: ${part.slice(0, 120)}`)
    }
    if (/£0\.00\b/.test(part)) throw new Error('A staff notice held a zero amount.')
  }
}
