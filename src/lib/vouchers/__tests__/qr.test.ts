import { describe, it, expect } from 'vitest'

import { QR_PREFIX, isQrCode, parseQrPayload, qrDataUri, qrPayload, qrPng } from '../qr'

const CODE = '0123456789abcdef0123456789abcdef'

describe('parseQrPayload', () => {
  it('accepts the prefix and 32 hex characters', () => {
    expect(parseQrPayload(`ANV1-${CODE}`)).toBe(CODE)
  })

  it('accepts any case and gives the code in lower case', () => {
    expect(parseQrPayload(`anv1-${CODE.toUpperCase()}`)).toBe(CODE)
    expect(parseQrPayload(`Anv1-${CODE}`)).toBe(CODE)
  })

  it('accepts surrounding spaces and a trailing carriage return or line feed', () => {
    expect(parseQrPayload(`  ANV1-${CODE}  `)).toBe(CODE)
    expect(parseQrPayload(`ANV1-${CODE}\r\n`)).toBe(CODE)
    expect(parseQrPayload(`ANV1-${CODE}\n`)).toBe(CODE)
    expect(parseQrPayload(`ANV1-${CODE}\r`)).toBe(CODE)
  })

  it.each([
    ['a voucher number', 'AN-2612-0001'],
    ['another version prefix', `ANV2-${CODE}`],
    ['no prefix', CODE],
    ['31 hex characters', `ANV1-${CODE.slice(1)}`],
    ['33 hex characters', `ANV1-${CODE}0`],
    ['non-hex characters', `ANV1-${CODE.slice(0, 31)}g`],
    ['an empty string', ''],
    ['text inside text', `see ANV1-${CODE} here`],
  ])('refuses %s', (_label, text) => {
    expect(parseQrPayload(text)).toBeNull()
  })

  it('refuses a value that is not a string', () => {
    expect(parseQrPayload(undefined as unknown as string)).toBeNull()
  })
})

describe('qrPayload and isQrCode', () => {
  it('puts the prefix in front of the code and round-trips', () => {
    expect(qrPayload(CODE)).toBe(`${QR_PREFIX}${CODE}`)
    expect(parseQrPayload(qrPayload(CODE))).toBe(CODE)
  })

  it('knows a bare code', () => {
    expect(isQrCode(CODE)).toBe(true)
    expect(isQrCode(CODE.toUpperCase())).toBe(false)
    expect(isQrCode(CODE.slice(1))).toBe(false)
  })
})

describe('the images', () => {
  it('makes a png data URI', async () => {
    const uri = await qrDataUri(CODE)
    expect(uri.startsWith('data:image/png;base64,')).toBe(true)
    expect(uri.length).toBeGreaterThan(200)
  })

  it('makes png bytes', async () => {
    const png = await qrPng(CODE)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  })
})
