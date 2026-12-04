import { GUEST, STAFF } from '@/lib/brand/palette'
import { formatDateInLondon } from '@/lib/dateUtils'
import { getAppUrl } from '@/lib/env'
import { GUEST_CONTACT } from '@/lib/guest-contact'
import { layout, voiceFor, type BrandVoice, type SigningEmail } from '../emails'
import { escapeHtml } from '../template-render'
import type { SigningBrand } from '../types'
import { COPY_LINK_DAYS } from './limits'

/**
 * The emails an uploaded document sends. Pure builders: they return subject, text and HTML and
 * send nothing, so each can be rendered with fixture data in a test before it reaches a person.
 *
 * Brand: `staff` is Orange Jelly (STAFF colours, the Orange Jelly wordmark) and `guest` is The
 * Anchor (GUEST colours, The Anchor mark). Every name and contact line comes from `voiceFor`, so
 * an Anchor email never carries Orange Jelly's name and the reverse. Nothing here describes what
 * the document says: the title is the owner's own, shown as written.
 *
 * A builder refuses (throws) when it has no title, no link or no real date, because an email
 * with a hole in it must not reach a client. The caller treats that as a failed send.
 */

export type { SigningEmail }

const DATE_ONLY = { day: 'numeric', month: 'long', year: 'numeric' } as const

/** One line, for a subject or a sentence: no line breaks a header could be split on. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function requireTitle(title: string): string {
  const clean = oneLine(title ?? '')
  if (!clean) throw new Error('An uploaded document email needs the document title.')
  return clean
}

function requireUrl(url: string, what: string): string {
  if (typeof url !== 'string' || !/^https?:\/\/\S+$/.test(url)) {
    throw new Error(`An uploaded document email needs ${what}.`)
  }
  return url
}

function firstName(name: string): string {
  const clean = oneLine(name ?? '')
  return clean.split(' ')[0] || 'there'
}

/** "Anna Example at The Anchor", or just the business when the owner's name is not known. */
function senderLabel(voice: BrandVoice, senderName: string | null): string {
  const name = senderName ? oneLine(senderName) : ''
  return name ? `${name} at ${voice.from}` : voice.from
}

function expiryDate(expiresAt: string): string {
  const parsed = new Date(expiresAt)
  if (Number.isNaN(parsed.getTime())) throw new Error('An uploaded document email needs a real expiry date.')
  return formatDateInLondon(parsed, DATE_ONLY)
}

/** The brand mark at the head of the email: the file the brand's own pages already use. */
function logoHeader(brand: SigningBrand): string {
  let src: string
  let alt: string
  let width: number
  if (brand === 'guest') {
    // The same hosted file the Anchor marketing emails use.
    src = `${GUEST_CONTACT.website}/images/branding/the-anchor-pub-logo-black-transparent.png`
    alt = 'The Anchor, Stanwell Moor Village'
    width = 132
  } else {
    try {
      src = `${getAppUrl()}/orange-jelly/logo-horizontal.png`
    } catch {
      return ''
    }
    alt = 'Orange Jelly'
    width = 168
  }
  const rule = brand === 'guest' ? GUEST.gold : STAFF.primary
  return `<div style="max-width:600px;margin:0 auto;padding:16px 16px 0"><img src="${escapeHtml(src)}" width="${width}" alt="${escapeHtml(alt)}" style="display:block;width:${width}px;height:auto;border:0;padding-bottom:12px;border-bottom:3px solid ${rule}"></div>`
}

function frame(brand: SigningBrand, body: string): string {
  return `${logoHeader(brand)}\n${body}`
}

/** The owner's own words, set apart from ours so nobody mistakes them for the template. */
function quotedMessage(voice: BrandVoice, message: string): string {
  const lines = message.replace(/\r\n?/g, '\n').trim().split('\n').map((line) => escapeHtml(line))
  return `<span style="display:block;border-left:4px solid ${voice.accent};padding:4px 0 4px 14px;color:${voice.text}">${lines.join('<br>')}</span>`
}

function quotedText(message: string): string[] {
  return message.replace(/\r\n?/g, '\n').trim().split('\n').map((line) => `> ${line}`)
}

export interface UploadedRequestEmailInput {
  brand: SigningBrand
  recipientName: string
  title: string
  signingUrl: string
  /** ISO instant the link stops working. */
  expiresAt: string
  /** True for the 3 and 7 day chasers. */
  isReminder?: boolean
  /** The sender's name, from `context.upload.sender_name`; null when unknown. */
  senderName: string | null
  /** The owner's personal message, from `context.upload.message`; null when there is none. */
  message: string | null
}

/** The email a signer gets with their link (or the reminder, with `isReminder`). */
export function buildUploadedRequestEmail(input: UploadedRequestEmailInput): SigningEmail {
  const voice = voiceFor(input.brand)
  const title = requireTitle(input.title)
  const url = requireUrl(input.signingUrl, 'the signing link')
  const expires = expiryDate(input.expiresAt)
  const name = firstName(input.recipientName)
  const sender = senderLabel(voice, input.senderName)
  const note = input.message && input.message.trim().length > 0 ? input.message : null
  const noteHeading = input.senderName && oneLine(input.senderName)
    ? `A note from ${oneLine(input.senderName)}:`
    : `A note from ${voice.from}:`

  const opening = input.isReminder
    ? `A reminder that "${title}", sent by ${sender}, is still waiting for your signature.`
    : `${sender} has sent you "${title}" to sign.`
  const newLink = 'This email has a new link. Any link we sent you before no longer works.'
  const how = 'It takes a couple of minutes on a phone or computer. You will see the whole document before you agree to anything.'
  const expiry = `The link is personal to you, so please do not forward it. It works until ${expires}.`
  const button = 'Read and sign'

  const text = [
    `Hi ${name},`,
    '',
    opening,
    ...(input.isReminder ? ['', newLink] : []),
    ...(note ? ['', noteHeading, ...quotedText(note)] : []),
    '',
    how,
    '',
    `${button} here:`,
    url,
    '',
    expiry,
    '',
    voice.contactLine,
    '',
    voice.from,
  ].join('\n')

  const paragraphs = [
    `Hi ${escapeHtml(name)},`,
    escapeHtml(opening),
    ...(input.isReminder ? [escapeHtml(newLink)] : []),
    ...(note ? [`${escapeHtml(noteHeading)}${quotedMessage(voice, note)}`] : []),
    escapeHtml(how),
    escapeHtml(expiry),
  ]

  return {
    subject: input.isReminder ? `Reminder: ${title}` : `Please sign: ${title}`,
    text,
    html: frame(input.brand, layout(voice, paragraphs, { label: button, url })),
  }
}

/** The reminder: the request email with `isReminder` set, so the two can never drift apart. */
export function buildUploadedReminderEmail(input: UploadedRequestEmailInput): SigningEmail {
  return buildUploadedRequestEmail({ ...input, isReminder: true })
}

/** "A", "A and B", "A, B and C". */
function joinNames(names: string[]): string {
  const clean = names.map((name) => oneLine(name)).filter((name) => name.length > 0)
  if (clean.length === 0) return ''
  if (clean.length === 1) return clean[0]
  return `${clean.slice(0, -1).join(', ')} and ${clean[clean.length - 1]}`
}

/** How the finished PDF reaches the reader: attached, or by a secure link when it is too large. */
function deliveryLines(input: { attached: boolean; copyUrl: string | null }): { text: string[]; paragraphs: string[]; url: string | null } {
  const record = 'Its last page is the signing record, which shows who signed and when. Please keep it somewhere safe.'
  if (input.attached) {
    const line = `Your copy is attached. ${record}`
    return { text: [line], paragraphs: [escapeHtml(line)], url: null }
  }
  if (!input.copyUrl) {
    throw new Error('A finished copy that is not attached needs its download link.')
  }
  const url = requireUrl(input.copyUrl, 'the download link')
  const why = 'The signed copy is too large to attach to an email, so you can download it with the link below.'
  const keep = `The link is personal to you, so please do not forward it. It works for ${COPY_LINK_DAYS} days. ${record}`
  return { text: [why, '', 'Download your copy here:', url, '', keep], paragraphs: [escapeHtml(why), escapeHtml(keep)], url }
}

export interface UploadedCompletedEmailInput {
  brand: SigningBrand
  recipientName: string
  title: string
  /** Set when the finished PDF is attached. */
  attached: boolean
  /** The secure copy link, set when the PDF is too large to attach. */
  copyUrl: string | null
}

/** A signer's copy of the finished document, attached or with the secure link. */
export function buildUploadedCompletedEmail(input: UploadedCompletedEmailInput): SigningEmail {
  const voice = voiceFor(input.brand)
  const title = requireTitle(input.title)
  const name = firstName(input.recipientName)
  const delivery = deliveryLines(input)
  const done = `Thank you. "${title}" has been signed by everyone who needed to sign it.`

  const text = [`Hi ${name},`, '', done, '', ...delivery.text, '', voice.contactLine, '', voice.from].join('\n')
  const paragraphs = [`Hi ${escapeHtml(name)},`, escapeHtml(done), ...delivery.paragraphs]
  return {
    subject: `Signed: ${title}`,
    text,
    html: frame(input.brand, layout(voice, paragraphs, delivery.url ? { label: 'Download your copy', url: delivery.url } : undefined)),
  }
}

export interface UploadedOwnerCopyEmailInput {
  brand: SigningBrand
  title: string
  signerNames: string[]
  attached: boolean
  copyUrl: string | null
}

/** The owner's copy of the finished document (replaces the old sender notice for this kind). */
export function buildUploadedOwnerCopyEmail(input: UploadedOwnerCopyEmailInput): SigningEmail {
  const voice = voiceFor(input.brand)
  const title = requireTitle(input.title)
  const delivery = deliveryLines(input)
  const who = joinNames(input.signerNames)
  const done = who
    ? `"${title}" has been signed by ${who}, and by you.`
    : `"${title}" has been signed by everyone who needed to sign it.`

  const text = [done, '', ...delivery.text, '', voice.from].join('\n')
  const paragraphs = [escapeHtml(done), ...delivery.paragraphs]
  return {
    subject: `Signed by everyone: ${title}`,
    text,
    html: frame(input.brand, layout(voice, paragraphs, delivery.url ? { label: 'Download your copy', url: delivery.url } : undefined)),
  }
}

export interface UploadedWithdrawnEmailInput {
  brand: SigningBrand
  recipientName: string
  title: string
  senderName: string | null
  /** Why it was withdrawn, as the owner wrote it; null when none was given. */
  reason: string | null
}

/** The notice to a person who had already signed that the document was withdrawn. */
export function buildUploadedWithdrawnEmail(input: UploadedWithdrawnEmailInput): SigningEmail {
  const voice = voiceFor(input.brand)
  const title = requireTitle(input.title)
  const name = firstName(input.recipientName)
  const sender = senderLabel(voice, input.senderName)
  const reason = input.reason && input.reason.trim().length > 0 ? input.reason : null
  const opening = `${sender} has withdrawn "${title}", which you had signed.`
  const closing = 'It is no longer open for signing and nothing more is needed from you.'
  const reasonHeading = 'The reason given:'

  const text = [
    `Hi ${name},`,
    '',
    opening,
    ...(reason ? ['', reasonHeading, ...quotedText(reason)] : []),
    '',
    closing,
    '',
    voice.contactLine,
    '',
    voice.from,
  ].join('\n')
  const paragraphs = [
    `Hi ${escapeHtml(name)},`,
    escapeHtml(opening),
    ...(reason ? [`${escapeHtml(reasonHeading)}${quotedMessage(voice, reason)}`] : []),
    escapeHtml(closing),
  ]
  return {
    subject: `Withdrawn: ${title}`,
    text,
    html: frame(input.brand, layout(voice, paragraphs)),
  }
}
