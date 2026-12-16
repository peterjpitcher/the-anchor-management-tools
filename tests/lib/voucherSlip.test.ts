import { describe, expect, it } from 'vitest'
import { buildSlipVoucher, customerFullName, prizeFromCopy, type SlipTypeRow, type SlipVoucherRow } from '@/lib/vouchers/slip'

const ROW: SlipVoucherRow = {
  voucher_number: 'AN-2612-0042',
  qr_code: '0123456789abcdef0123456789abcdef',
  type_id: 'food-10',
  expiry_date: '2027-01-14',
  terms_version: 'v2.1',
}
const TYPE: SlipTypeRow = {
  copy: { prize: '&pound;10 towards food', headline: 'ignored' },
  slip_text: '£10 towards food from our menu. Not for drinks.',
  alcohol: false,
  requires_booking: false,
}

describe('buildSlipVoucher', () => {
  it('builds the one shape the till prints from', () => {
    expect(buildSlipVoucher(ROW, TYPE, { first_name: 'Fixture', last_name: 'Guest' })).toStrictEqual({
      number: 'AN-2612-0042',
      qrCode: 'ANV1-0123456789abcdef0123456789abcdef',
      typeId: 'food-10',
      prize: '£10 towards food',
      slipText: '£10 towards food from our menu. Not for drinks.',
      alcohol: false,
      requiresBooking: false,
      customerName: 'Fixture Guest',
      expiryDate: '2027-01-14',
      termsVersion: 'v2.1',
    })
  })

  it('decodes entities in the short line too, and carries the type flags', () => {
    const built = buildSlipVoucher(
      ROW,
      { ...TYPE, slip_text: 'One 750ml bottle of house ros&eacute;.', alcohol: true, requires_booking: true },
      { first_name: 'Zoë', last_name: null }
    )
    expect(built).toMatchObject({ slipText: 'One 750ml bottle of house rosé.', alcohol: true, requiresBooking: true, customerName: 'Zoë' })
  })

  it.each([
    ['no customer', ROW, TYPE, null],
    ['a customer with no name', ROW, TYPE, { first_name: ' ', last_name: null }],
    ['no type', ROW, null, { first_name: 'A', last_name: 'B' }],
    ['no short line', ROW, { ...TYPE, slip_text: null }, { first_name: 'A', last_name: 'B' }],
    ['a blank short line', ROW, { ...TYPE, slip_text: '  ' }, { first_name: 'A', last_name: 'B' }],
    ['no prize words', ROW, { ...TYPE, copy: {} }, { first_name: 'A', last_name: 'B' }],
    ['no use by date', { ...ROW, expiry_date: null }, TYPE, { first_name: 'A', last_name: 'B' }],
  ])('is null for %s, so nothing is ever sent blank', (_label, row, type, customer) => {
    expect(buildSlipVoucher(row, type, customer)).toBeNull()
  })
})

describe('prizeFromCopy and customerFullName', () => {
  it('reads the prize as plain text', () => {
    expect(prizeFromCopy({ prize: 'A bottle of house wine' })).toBe('A bottle of house wine')
    expect(prizeFromCopy({ prize: 5 })).toBeNull()
    expect(prizeFromCopy(null)).toBeNull()
    expect(prizeFromCopy('text')).toBeNull()
  })

  it('joins first and last name, trimmed', () => {
    expect(customerFullName({ first_name: ' Ada ', last_name: 'Lovelace ' })).toBe('Ada Lovelace')
    expect(customerFullName({ first_name: null, last_name: 'Smith' })).toBe('Smith')
    expect(customerFullName(null)).toBeNull()
  })
})
