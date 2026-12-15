import { formatDateInLondon } from '@/lib/dateUtils'
import { describeFeedbackVisit, type FeedbackVisit } from '@/lib/feedback/visit-format'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export interface ManagerFeedbackEmailInput {
  rating: number
  comments?: string | null
  customerName?: string | null
  customerEmail?: string | null
  customerPhone?: string | null
  contactConsent: boolean
  submittedAt?: Date
  /** The visit the feedback is about, when the guest came from their own review link. */
  visit?: FeedbackVisit | null
}

export function buildManagerFeedbackEmail(input: ManagerFeedbackEmailInput): {
  subject: string
  html: string
} {
  const subject = 'New guest feedback (The Anchor)'

  const submittedLabel = formatDateInLondon(input.submittedAt ?? new Date(), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })

  const comments = input.comments?.trim()

  const visit = input.visit ? describeFeedbackVisit(input.visit) : null

  const details = [
    `<li><strong>Visit:</strong> ${visit ? escapeHtml(`${visit.when} (${visit.detail})`) : 'Not known'}</li>`,
    `<li><strong>Rating:</strong> ${escapeHtml(String(input.rating))} / 5</li>`,
    `<li><strong>Comments:</strong> ${comments ? escapeHtml(comments) : 'Not provided'}</li>`,
    `<li><strong>Submitted:</strong> ${escapeHtml(submittedLabel)}</li>`
  ]

  const parts = [
    '<p>A guest has left feedback via the review page.</p>',
    '<ul>',
    ...details,
    '</ul>'
  ]

  if (input.contactConsent) {
    const name = input.customerName?.trim()
    const email = input.customerEmail?.trim()
    const phone = input.customerPhone?.trim()

    parts.push(
      '<p><strong>Contact details</strong></p>',
      '<ul>',
      `<li><strong>Name:</strong> ${name ? escapeHtml(name) : 'Not provided'}</li>`,
      `<li><strong>Email:</strong> ${email ? escapeHtml(email) : 'Not provided'}</li>`,
      `<li><strong>Phone:</strong> ${phone ? escapeHtml(phone) : 'Not provided'}</li>`,
      '</ul>'
    )
  } else {
    parts.push('<p>Guest did not leave contact details.</p>')
  }

  return { subject, html: parts.join('') }
}
