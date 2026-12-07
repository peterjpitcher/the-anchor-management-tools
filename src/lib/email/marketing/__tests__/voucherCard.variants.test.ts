import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { renderShellHead } from '../blocks/shell'
import { voucherCard, type VoucherCardData } from '../blocks/voucher_card'
import { VOUCHER_SHELL_RULES } from './voucherShellRules'

/**
 * The registry-driven fidelity suite checks one sample per block, which for the voucher card
 * is the 10%, named, standard variant. The designer drew four more, and each one moves a
 * different row: the 25% card changes copy only, the expiring card recolours the date band,
 * the no-name card drops a row and moves its padding onto the headline, and the logo card adds
 * a row and tightens the kicker. Every one gets its own byte-for-byte comparison here.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = path.join(HERE, '..', 'blocks', '__fixtures__')

function fixture(name: string): string {
  return readFileSync(path.join(FIXTURE_DIR, name), 'utf8')
}

function render(overrides: Partial<VoucherCardData>): string {
  return voucherCard.render(voucherCard.schema.parse({ ...voucherCard.sample, ...overrides }))
}

const TWENTY_FIVE_CONDITIONS = [
  '25% off food for the booked table, in one visit.',
  ...voucherCard.sample.conditions.slice(1),
]

describe('the voucher card variants', () => {
  it.each([
    ['lib_voucher_card_25.html', { headline: '25% off your food', conditions: TWENTY_FIVE_CONDITIONS }],
    ['lib_voucher_card_expiring.html', { expiring: true }],
    ['lib_voucher_card_no_name.html', { first_name: '' }],
    ['lib_voucher_card_logo.html', { show_logo: true }],
  ] as const)('reproduces %s byte for byte', (file, overrides) => {
    expect(render(overrides)).toBe(fixture(file))
  })

  it('treats a name of only spaces as no name, so nobody is greeted "For  ’s table"', () => {
    expect(render({ first_name: '   ' })).toBe(fixture('lib_voucher_card_no_name.html'))
  })

  it('escapes the name, which comes from a customer record anyone can type into', () => {
    const html = render({ first_name: 'Jo <b>&' })
    expect(html).toContain('For Jo &lt;b&gt;&amp;&rsquo;s table')
    expect(html).not.toContain('<b>')
  })

  it('refuses fewer than six conditions, because CAP Code 8.17 wants them all in the email', () => {
    const parsed = voucherCard.schema.safeParse({
      ...voucherCard.sample,
      conditions: voucherCard.sample.conditions.slice(0, 5),
    })
    expect(parsed.success).toBe(false)
  })

  it('carries the number, the closing date and every condition in the plain-text part', () => {
    const text = voucherCard.text(voucherCard.schema.parse({ ...voucherCard.sample, expiring: true }))
    expect(text).toContain('Voucher number: AN-2611-0042')
    expect(text).toContain('Expiring soon. Valid until Thursday 11 December 2026')
    for (const condition of voucherCard.sample.conditions) {
      expect(text).toContain(condition)
    }
  })
})

describe('the voucher card phone rules', () => {
  it('are in the shell, so the classes on the number and date cells do something', () => {
    const head = renderShellHead({ title: 'x', preheader: 'y' })
    expect(head).toContain(VOUCHER_SHELL_RULES)
    expect(voucherCard.render(voucherCard.sample)).toContain('class="vc-num"')
    expect(voucherCard.render(voucherCard.sample)).toContain('class="vc-date"')
  })

  it('match the voucher handover file exactly', () => {
    const handover = readFileSync(
      path.join(HERE, '..', '..', '..', '..', '..', 'docs/design/email-handover/anchor-email-blocks-voucher.html'),
      'utf8',
    )
    expect(handover).toContain(VOUCHER_SHELL_RULES)
  })
})

/**
 * A14: the voucher's own QR and the till rules, put on the card per guest at send time. These rows
 * are not in the designer's handover, so the fixture is this repository's own render of the sample
 * with both set; a card with neither is still the designer's card byte for byte (the tests above).
 */
describe('the voucher card with a QR and the till rules', () => {
  const CODE = '0123456789abcdef0123456789abcdef'
  const QR_URL = `https://management.example.com/api/vouchers/qr/${CODE}`
  const RULES = 'Only on: Mains. Monday to Friday, 12:00 to 15:00.'

  it('reproduces lib_voucher_card_qr.html byte for byte', () => {
    expect(render({ qr_url: QR_URL, rules_text: RULES })).toBe(fixture('lib_voucher_card_qr.html'))
  })

  it('shows the QR image from /api/vouchers/qr/<code> under Show this at the bar, with the rules in words', () => {
    const html = render({ qr_url: QR_URL, rules_text: RULES })
    expect(html).toContain(`<img src="${QR_URL}" width="168" height="168" alt="Voucher QR code"`)
    expect(html).toContain('Show this at the bar')
    expect(html).toContain('Where and when:</span> Only on: Mains. Monday to Friday, 12:00 to 15:00.')
    expect(html).not.toMatch(/undefined|NaN|Invalid Date|£0\.00|&pound;0\.00|\[object/)
  })

  it('puts the QR and the rules between the how-to line and the conditions', () => {
    const html = render({ qr_url: QR_URL, rules_text: RULES })
    const how = html.indexOf('Book a table, then show this email at the bar.')
    const qr = html.indexOf('Show this at the bar')
    const rules = html.indexOf('Where and when:')
    const conditions = html.indexOf('>Conditions<')
    expect(how).toBeGreaterThan(-1)
    expect(how).toBeLessThan(qr)
    expect(qr).toBeLessThan(rules)
    expect(rules).toBeLessThan(conditions)
  })

  it('adds nothing when there is no code or no rules', () => {
    const plain = render({})
    expect(plain).not.toContain('Voucher QR code')
    expect(plain).not.toContain('Where and when')
    expect(render({ rules_text: RULES })).not.toContain('Voucher QR code')
    expect(render({ qr_url: QR_URL })).not.toContain('Where and when')
  })

  it('escapes the rules text and the image address', () => {
    const html = render({ qr_url: `${QR_URL}?a=1&b="2"`, rules_text: 'Only on: <b>x</b> & y.' })
    expect(html).toContain('Only on: &lt;b&gt;x&lt;/b&gt; &amp; y.')
    expect(html).not.toContain('<b>x</b>')
    expect(html).toContain('?a=1&amp;b=&quot;2&quot;')
    expect(html).not.toContain('b="2"')
  })

  it('refuses a QR address that is not http or https, and rules over 300 characters', () => {
    expect(voucherCard.schema.safeParse({ ...voucherCard.sample, qr_url: 'javascript:alert(1)' }).success).toBe(false)
    expect(voucherCard.schema.safeParse({ ...voucherCard.sample, qr_url: 'data:image/png;base64,AAAA' }).success).toBe(false)
    expect(voucherCard.schema.safeParse({ ...voucherCard.sample, rules_text: 'x'.repeat(301) }).success).toBe(false)
  })

  it('adds the rules to the plain text version, and no QR line', () => {
    const text = voucherCard.text(voucherCard.schema.parse({ ...voucherCard.sample, qr_url: QR_URL, rules_text: RULES })) as string
    expect(text).toContain(`Where and when: ${RULES}`)
    expect(text).not.toContain('api/vouchers/qr')
    expect(text).not.toMatch(/undefined|NaN|Invalid Date/)
  })
})
