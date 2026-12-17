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

describe('money vouchers and balance vouchers (Peter, 17 December 2026)', () => {
  const MONEY: SlipTypeRow = { ...TYPE, discount_kind: 'fixed', till_offer_kind: null, value_pence: 1000 }

  it('marks a money voucher as one that can be part-used', () => {
    expect(buildSlipVoucher({ ...ROW, value_pence: 1000 }, MONEY, { first_name: 'A', last_name: 'B' })).toMatchObject({ partUse: true })
  })

  it('never marks an offer or a percentage voucher', () => {
    const offer = buildSlipVoucher({ ...ROW, value_pence: 0 }, { ...MONEY, till_offer_kind: 'free', value_pence: 0 }, { first_name: 'A', last_name: 'B' })
    const percent = buildSlipVoucher(ROW, { ...MONEY, discount_kind: 'percent', value_pence: null }, { first_name: 'A', last_name: 'B' })
    expect(offer).not.toHaveProperty('partUse')
    expect(percent).not.toHaveProperty('partUse')
  })

  it('prints what is left on a balance voucher, and where it came from', () => {
    const built = buildSlipVoucher(
      { ...ROW, value_pence: 420, balance_of: { voucher_number: 'AN-2612-0007' } },
      MONEY,
      { first_name: 'A', last_name: 'B' }
    )
    expect(built).toMatchObject({
      prize: '£4.20 left to spend',
      slipText: '£4.20 towards food from our menu. Not for drinks. Left from AN-2612-0007.',
      partUse: true,
      balanceOf: 'AN-2612-0007',
    })
  })

  it('prints a balance voucher of an old card that has no customer', () => {
    const built = buildSlipVoucher({ ...ROW, value_pence: 500, balance_of: { voucher_number: 'AN-2612-0007' } }, MONEY, null)
    expect(built).toMatchObject({ customerName: 'Our guest', prize: '£5 left to spend' })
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
