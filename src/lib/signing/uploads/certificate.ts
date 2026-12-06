import { GUEST, STAFF } from '@/lib/brand/palette'
import { COMPANY_DETAILS } from '@/lib/company-details'
import { getAnchorLogoDataUri } from '@/lib/pdf/anchor-logo'
import { getDocumentLogoDataUri } from '@/lib/pdf/document-logo'
import { formatSigningInstant, type CertificateParty } from '../certificate'
import { describeDevice, describeLocation } from '../evidence'
import { signingRoleLabel } from '../kinds'
import { escapeHtml } from '../template-render'
import type { SigningBrand, SigningDocumentRow, SigningFieldRow, SigningMethod, SigningSignatureStyle } from '../types'
import { readUploadedContext } from './context'
import { FIELD_TYPE_LABEL } from './field-labels'

/**
 * The record page for an uploaded document: the last page of the finished PDF, in the document's
 * brand. It is built while the document is being finished, so it must never throw: anything
 * missing is written as "Not recorded", never left blank and never printed as `undefined`.
 *
 * Every value that came from a person (names, field values, the wording they agreed to, the
 * browser string) goes through `escapeHtml`. Staff documents carry the Orange Jelly name, colours
 * and wordmark; guest documents carry The Anchor's name, colours and mark; neither carries the
 * other's.
 */

const NOT_RECORDED = 'Not recorded'

interface BrandStyle {
  name: string
  text: string
  muted: string
  border: string
  accent: string
  logo: string | undefined
}

function brandStyle(brand: SigningBrand): BrandStyle {
  if (brand === 'guest') {
    return {
      name: COMPANY_DETAILS.tradingName,
      text: GUEST.text,
      muted: GUEST.textMuted,
      border: GUEST.border,
      accent: GUEST.green,
      logo: getAnchorLogoDataUri(),
    }
  }
  return {
    name: COMPANY_DETAILS.legalName,
    text: STAFF.text,
    muted: STAFF.textMuted,
    border: STAFF.border,
    accent: STAFF.primary,
    logo: getDocumentLogoDataUri(),
  }
}

const METHOD_LABELS: Record<SigningMethod, string> = {
  link: 'Personal link sent by email',
  portal: 'Signed in to the staff portal',
  in_person: 'In person, on a device handed over by a manager',
  sender: 'Signed in the management app by the person who sent the document',
}

const STYLE_LABELS: Record<SigningSignatureStyle, string> = {
  typed: 'Typed name, shown in a handwriting font',
  image: 'Uploaded image of their signature',
  drawn: 'Drawn on screen',
}

/** A time for the record, or "Not recorded" when there is none or it cannot be read. */
function instant(iso: string | null | undefined): string {
  if (!iso || Number.isNaN(new Date(iso).getTime())) return NOT_RECORDED
  return formatSigningInstant(iso)
}

function text(value: string | null | undefined): string {
  return value && value.trim().length > 0 ? value : NOT_RECORDED
}

function row(label: string, value: string, mono = false): string {
  return `<tr><th>${escapeHtml(label)}</th><td${mono ? ' class="fingerprint"' : ''}>${escapeHtml(value)}</td></tr>`
}

function fieldValue(field: SigningFieldRow, party: CertificateParty): string {
  switch (field.type) {
    case 'signature':
      return party.signature_style ? `Signed (${STYLE_LABELS[party.signature_style].toLowerCase()})` : 'Signed'
    case 'checkbox':
      return field.value === 'true' ? 'Ticked' : 'Not ticked'
    default:
      return field.value && field.value.trim().length > 0 ? field.value : '(left blank)'
  }
}

function fieldRows(party: CertificateParty, fields: SigningFieldRow[]): string {
  const own = fields
    .filter((field) => field.party_id === party.id)
    .slice()
    .sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))
  if (own.length === 0) return ''
  const body = own
    .map((field) => {
      const label = field.label && field.label.trim().length > 0 ? field.label : FIELD_TYPE_LABEL[field.type]
      // A date field is filled by the system at the moment of signing: its time is the signing time.
      const saved = field.filled_at ?? (field.type === 'date_signed' ? party.signed_at : null)
      return `<tr><td>${escapeHtml(label)} (page ${escapeHtml(String(field.page))})</td><td>${escapeHtml(fieldValue(field, party))}</td><td>${escapeHtml(instant(saved))}</td></tr>`
    })
    .join('')
  return `<table class="fields"><thead><tr><th>Field</th><th>What they entered</th><th>Saved</th></tr></thead><tbody>${body}</tbody></table>`
}

function partyBlock(party: CertificateParty, fields: SigningFieldRow[]): string {
  if (party.status !== 'signed') return ''
  const isBusiness = party.role === 'company'
  const rows: string[] = [
    row('Name on our records', text(party.name)),
    row('Role', signingRoleLabel(party.role)),
  ]
  if (!isBusiness) {
    rows.push(
      row('Signing as', party.signing_for_company ? `For a company: ${text(party.company_name)}` : 'As an individual')
    )
    if (party.signing_for_company) {
      rows.push(row('Job title', text(party.job_title)))
      rows.push(
        row(
          'Authority',
          party.authority_confirmed
            ? `Ticked to confirm they are authorised to sign for ${text(party.company_name)}`
            : 'Not ticked'
        )
      )
    }
  }
  rows.push(row('Name typed', text(party.typed_name)))
  rows.push(row('How they signed', party.signature_style ? STYLE_LABELS[party.signature_style] : NOT_RECORDED))
  if (party.signature_style && party.signature_style !== 'typed') {
    rows.push(row('Signature image fingerprint (SHA-256)', text(party.signature_image_sha256), true))
  }
  rows.push(row('Signed', instant(party.signed_at)))
  rows.push(row('How the signing was made', party.method ? METHOD_LABELS[party.method] : NOT_RECORDED))
  if (!isBusiness) {
    rows.push(row('Link sent to', text(party.email)))
    rows.push(row('Link opened', instant(party.first_opened_at)))
    rows.push(row('Document shown to them', instant(party.document_viewed_at)))
  }
  rows.push(row('Internet address', text(party.signed_ip)))
  rows.push(
    row('Approximate location', describeLocation({ city: party.signed_city, region: party.signed_region, country: party.signed_country }))
  )
  rows.push(row('Device', describeDevice(party.signed_user_agent)))
  rows.push(row('Agreed to', text(party.agreed_text)))

  return `<section class="party">
    <h2>${escapeHtml(text(party.name))}</h2>
    <table>${rows.join('')}</table>
    ${fieldRows(party, fields)}
  </section>`
}

/** The record page for an uploaded document, in the document's brand. Returns HTML. */
export function renderUploadedCertificateHtml(input: {
  document: SigningDocumentRow
  parties: CertificateParty[]
  fields: SigningFieldRow[]
}): string {
  const { document } = input
  const brand = brandStyle(document.brand)
  const upload = readUploadedContext(document.context)
  const signed = input.parties.filter((party) => party.status === 'signed')

  const fingerprints: string[] = [
    row('Original file as uploaded (SHA-256)', text(upload?.uploaded_sha256), true),
  ]
  if (upload?.original_sha256 && upload.original_sha256 !== upload.uploaded_sha256) {
    fingerprints.push(row('Original after preparation (SHA-256)', upload.original_sha256, true))
  }
  fingerprints.push(row('Document as sent for signing, with the sender’s signature (SHA-256)', text(document.source_sha256), true))

  const logo = brand.logo
    ? `<img class="logo" src="${escapeHtml(brand.logo)}" alt="${escapeHtml(brand.name)}">`
    : ''

  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="UTF-8">
<title>Signing record</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Arial, Helvetica, sans-serif; font-size: 9pt; line-height: 1.4; color: ${brand.text}; }
  .logo { display: block; height: 26px; width: auto; margin: 0 0 8px; }
  .head { border-bottom: 3px solid ${brand.accent}; margin-bottom: 10px; padding-bottom: 6px; }
  h1 { font-size: 16pt; margin: 0 0 4px; color: ${brand.accent}; }
  .lede { margin: 0 0 8px; color: ${brand.muted}; }
  h2 { font-size: 11pt; margin: 0 0 4px; color: ${brand.accent}; }
  table { width: 100%; border-collapse: collapse; margin: 0 0 8px; }
  th, td { text-align: left; vertical-align: top; padding: 3px 0; border-bottom: 1px solid ${brand.border}; }
  table.fields th, table.fields td { padding: 3px 6px 3px 0; }
  table.fields th { color: ${brand.muted}; font-size: 8pt; }
  th { width: 34%; font-weight: normal; color: ${brand.muted}; padding-right: 10px; }
  table.fields th { width: auto; }
  td { word-break: break-word; }
  .party { break-inside: avoid; margin-top: 12px; }
  .fingerprint { font-family: 'Courier New', Courier, monospace; font-size: 8pt; }
  .note { margin-top: 12px; font-size: 8pt; color: ${brand.muted}; break-inside: avoid; }
</style>
</head>
<body>
  <div class="head">
    ${logo}
    <h1>Signing record</h1>
    <p class="lede">This page records how the document before it was signed. It was added automatically by ${escapeHtml(brand.name)}.</p>
  </div>
  <table>
    ${row('Document', text(document.title))}
    ${row('Version', String(document.version))}
    ${row('Reference', text(document.id))}
    ${row('Sent', instant(document.sent_at))}
    ${row('Completed', instant(document.completed_at))}
    ${fingerprints.join('\n    ')}
  </table>
  ${signed.map((party) => partyBlock(party, input.fields)).join('\n')}
  <p class="note">
    All times are UK time. A fingerprint is calculated from the exact contents of a file: any change to the
    file, however small, produces a different one. The fingerprint of the finished file, this page included,
    is not printed here because a file cannot contain its own fingerprint; it is recorded in our system when
    the file is made, so any copy can be checked against it. The location is approximate, worked out from the
    internet address, and is usually the nearest town.
  </p>
</body>
</html>`
}
