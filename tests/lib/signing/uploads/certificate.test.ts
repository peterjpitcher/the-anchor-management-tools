// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { GUEST, STAFF } from '@/lib/brand/palette'
import { getAnchorLogoDataUri } from '@/lib/pdf/anchor-logo'
import { getDocumentLogoDataUri } from '@/lib/pdf/document-logo'
import type { CertificateParty } from '@/lib/signing/certificate'
import { renderUploadedCertificateHtml } from '@/lib/signing/uploads/certificate'
import type { SigningBrand, SigningDocumentRow, SigningFieldRow } from '@/lib/signing/types'

const EM_DASH = String.fromCharCode(0x2014)
const UPLOADED = 'a'.repeat(64)
const PREPARED = 'b'.repeat(64)
const SENT = 'c'.repeat(64)
const IMAGE = 'd'.repeat(64)

function documentFor(brand: SigningBrand, overrides: Partial<SigningDocumentRow> = {}): SigningDocumentRow {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    kind: 'uploaded_document', mode: 'sign', brand, title: 'Supply Agreement 2027', summary: null,
    subject_type: 'signing_upload', subject_id: 's', series_key: 'uploaded_document', version: 2,
    template_id: null, template_version: null,
    context: { upload: { draft_id: 'd', message: null, sender_name: 'Pat Owner', original_sha256: PREPARED, uploaded_sha256: UPLOADED, page_count: 3, owner_party_id: 'p-owner' } },
    status: 'completed', source_pdf_path: 'x', source_sha256: SENT, final_pdf_path: 'y', final_sha256: 'e'.repeat(64),
    supersedes_id: null, expires_at: '2027-01-03T10:00:00.000Z',
    sent_at: '2026-07-01T09:00:00.000Z', completed_at: '2026-07-01T11:00:05.000Z',
    completion_applied_at: null, copies_sent_at: null, voided_at: null, voided_by: null, void_reason: null,
    created_by: 'u', created_at: '2026-07-01T09:00:00.000Z', updated_at: '2026-07-01T09:00:00.000Z',
    ...overrides,
  }
}

function partyFor(id: string, extra: Partial<CertificateParty>): CertificateParty {
  return {
    id, document_id: '99999999-9999-4999-8999-999999999999', role: 'client', name: 'Sam Example', email: 'sam@example.test',
    phone: null, employee_id: null, customer_id: null, hashed_token: null, token_expires_at: null,
    identity_check: 'none', identity_check_failures: 0, identity_checked_at: null, status: 'signed',
    first_opened_at: '2026-07-01T09:30:00.000Z', document_viewed_at: '2026-07-01T09:31:00.000Z',
    last_reminded_at: null, reminder_count: 0, method: 'link', typed_name: 'Sam Example',
    agreed_text: 'I have read "Supply Agreement 2027" and I agree to it.', signed_at: '2026-07-01T10:00:00.000Z',
    signed_ip: '203.0.113.9', signed_user_agent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    signed_city: 'Staines-upon-Thames', signed_region: 'ENG', signed_country: 'GB', auth_user_id: null, witnessed_by: null,
    declined_at: null, decline_reason: null, signature_style: 'typed', signature_image_path: null, signature_image_sha256: null,
    job_title: null, company_name: null, signing_for_company: false, authority_confirmed: false,
    created_at: '2026-07-01T09:00:00.000Z', updated_at: '2026-07-01T10:00:00.000Z',
    ...extra,
  }
}

const field = (id: string, party: string, type: SigningFieldRow['type'], extra: Partial<SigningFieldRow> = {}): SigningFieldRow => ({
  id, document_id: 'd', party_id: party, type, label: null, required: true, page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.05,
  value: null, filled_at: '2026-07-01T09:58:00.000Z', created_at: '2026-07-01T09:00:00.000Z', ...extra,
})

const OWNER = partyFor('p-owner', {
  role: 'company', name: 'Pat Owner', email: null, method: 'sender', typed_name: 'Pat Owner', signature_style: 'image',
  signature_image_sha256: IMAGE, first_opened_at: null, document_viewed_at: null, signed_at: '2026-07-01T09:00:03.000Z',
})
const PRIVATE_SIGNER = partyFor('p-private', {})
const COMPANY_SIGNER = partyFor('p-company', {
  name: 'Jo Director', email: 'jo@example.test', role: 'supplier', signing_for_company: true, company_name: 'Widgets & Co <Ltd>',
  job_title: 'Managing Director', authority_confirmed: true, signature_style: 'drawn', signature_image_sha256: IMAGE,
})

const FIELDS: SigningFieldRow[] = [
  field('f1', 'p-owner', 'signature'),
  field('f2', 'p-private', 'signature'),
  field('f3', 'p-private', 'full_name', { value: 'Sam Example' }),
  field('f4', 'p-private', 'date_signed', { value: '01 Jul 2026', filled_at: null }),
  field('f5', 'p-company', 'text', { label: 'Company number', value: '12345678', page: 2 }),
  field('f6', 'p-company', 'checkbox', { label: 'Terms accepted', value: 'true', page: 2, y: 0.5 }),
  field('f7', 'p-company', 'text', { label: 'VAT number', value: null, required: false, page: 2, y: 0.7 }),
]

const URLS = /https?:\/\/[^\s"'<>)]+/g
function render(brand: SigningBrand, overrides: Partial<SigningDocumentRow> = {}, parties = [OWNER, PRIVATE_SIGNER, COMPANY_SIGNER]): string {
  return renderUploadedCertificateHtml({ document: documentFor(brand, overrides), parties, fields: FIELDS })
}

describe.each<SigningBrand>(['staff', 'guest'])('the record page, %s brand', (brand) => {
  const html = render(brand)

  it('has no holes', () => {
    expect(html).not.toMatch(/undefined|Invalid Date|NaN|\bnull\b/)
    expect(html).not.toContain(EM_DASH)
    expect(html).toContain('Supply Agreement 2027')
  })

  it('shows every signer, the owner included, with their details', () => {
    expect(html).toContain('Pat Owner')
    expect(html).toContain('Sam Example')
    expect(html).toContain('Jo Director')
    expect(html).toContain('sam@example.test')
    expect(html).toContain('203.0.113.9')
    expect(html).toContain('Staines-upon-Thames, ENG, GB')
    expect(html).toContain('Chrome on Android (mobile)')
    expect(html).toContain('I have read &quot;Supply Agreement 2027&quot; and I agree to it.')
    // London time with the zone, in summer.
    expect(html).toContain('1 July 2026 at 11:00:00 BST')
    expect(html).toContain('Link opened')
    expect(html).toContain('Document shown to them')
  })

  it('names how each person signed and fingerprints their image', () => {
    expect(html).toContain('Typed name, shown in a handwriting font')
    expect(html).toContain('Drawn on screen')
    expect(html).toContain('Uploaded image of their signature')
    expect(html).toContain(IMAGE)
  })

  it('asks a company signer for job title and authority, and a private individual for neither', () => {
    expect(html).toContain('For a company: Widgets &amp; Co &lt;Ltd&gt;')
    expect(html).toContain('Managing Director')
    expect(html).toContain('Ticked to confirm they are authorised to sign for Widgets &amp; Co &lt;Ltd&gt;')
    expect(html).toContain('As an individual')
    const privateBlock = html.split('<section class="party">').find((part) => part.includes('Sam Example') && !part.includes('Jo Director'))!
    expect(privateBlock).not.toContain('Job title')
    expect(privateBlock).not.toContain('Authority')
  })

  it('lists every field with its label, value and time saved', () => {
    expect(html).toContain('Company number (page 2)')
    expect(html).toContain('12345678')
    expect(html).toContain('Terms accepted (page 2)')
    expect(html).toContain('Ticked')
    expect(html).toContain('(left blank)')
    expect(html).toContain('01 Jul 2026')
    expect(html).toContain('1 July 2026 at 10:58:00 BST')
  })

  it('shows the three document fingerprints and says why the finished one is not printed', () => {
    expect(html).toContain(UPLOADED)
    expect(html).toContain(PREPARED)
    expect(html).toContain(SENT)
    expect(html).not.toContain('e'.repeat(64))
    expect(html).toContain('a file cannot contain its own fingerprint')
    expect(html).toContain('Version')
    expect(html).toContain('99999999-9999-4999-8999-999999999999')
  })

  it('escapes every value that came from a person', () => {
    const hostile = renderUploadedCertificateHtml({
      document: documentFor(brand, { title: '<img src=x onerror=alert(1)>' }),
      parties: [partyFor('p-x', { name: '<b>Bad</b>', typed_name: '<script>x</script>', agreed_text: '<i>agreed</i>', signed_user_agent: '<u>agent</u>', signed_city: '<s>town</s>' })],
      fields: [field('fx', 'p-x', 'text', { label: '<h1>Label</h1>', value: '<svg onload=1>' })],
    })
    expect(hostile.replace(/data:image[^"]+/g, '').match(/<(img src=x|b>|script|i>|u>|s>|h1>Label|svg)/g)).toBeNull()
    expect(hostile).toContain('&lt;svg onload=1&gt;')
  })

  it('does not throw and never prints a hole when the upload context or evidence is missing', () => {
    const bare = renderUploadedCertificateHtml({
      document: documentFor(brand, { context: {}, completed_at: null }),
      parties: [partyFor('p-bare', { signed_ip: null, signed_user_agent: null, signed_city: null, signed_region: null, signed_country: null, first_opened_at: null, document_viewed_at: null, typed_name: null, agreed_text: null, signature_style: null, method: null })],
      fields: [],
    })
    expect(bare).not.toMatch(/undefined|Invalid Date|NaN|\bnull\b/)
    expect(bare).toContain('Not recorded')
  })

  it('leaves a person who has not signed off the page', () => {
    const waiting = render(brand, {}, [OWNER, partyFor('p-wait', { name: 'Wendy Waiting', status: 'pending', signed_at: null })])
    expect(waiting).not.toContain('Wendy Waiting')
  })
})

describe('the two brands never show each other', () => {
  const staff = render('staff')
  const guest = render('guest')
  const strip = (html: string): string => html.replace(URLS, '').replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, '')

  it('an Anchor record page carries The Anchor name, colours and mark and nothing of Orange Jelly', () => {
    expect(strip(guest)).not.toMatch(/orange\s*jelly/i)
    expect(guest.toLowerCase()).toContain(GUEST.green.toLowerCase())
    expect(guest.toLowerCase()).not.toContain(STAFF.primary.toLowerCase())
    expect(guest).toContain('added automatically by The Anchor')
    const anchor = getAnchorLogoDataUri()
    const orangeJelly = getDocumentLogoDataUri()
    expect(anchor).toBeDefined()
    expect(guest).toContain(anchor!)
    if (orangeJelly) expect(guest).not.toContain(orangeJelly)
  })

  it('an Orange Jelly record page carries Orange Jelly name, colours and wordmark and nothing of The Anchor', () => {
    expect(strip(staff)).not.toMatch(/anchor/i)
    expect(staff.toLowerCase()).toContain(STAFF.primary.toLowerCase())
    expect(staff.toLowerCase()).not.toContain(GUEST.green.toLowerCase())
    expect(staff).toContain('added automatically by Orange Jelly Limited')
    const anchor = getAnchorLogoDataUri()
    const orangeJelly = getDocumentLogoDataUri()
    expect(orangeJelly).toBeDefined()
    expect(staff).toContain(orangeJelly!)
    if (anchor) expect(staff).not.toContain(anchor)
  })
})
