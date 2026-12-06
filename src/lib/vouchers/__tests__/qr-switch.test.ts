import { afterEach, describe, expect, it, vi } from 'vitest'

import { voucherQrEnabled } from '../qr-switch'
import { cardQrDataUri } from '../qr'
import { voucherQrUrl } from '@/lib/email/marketing/voucher-extras'

const CODE = '0123456789abcdef0123456789abcdef'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the voucher QR switch (VOUCHER_QR_ENABLED)', () => {
  it('is off when unset, empty or anything but the word true', () => {
    vi.stubEnv('VOUCHER_QR_ENABLED', '')
    expect(voucherQrEnabled()).toBe(false)
    vi.stubEnv('VOUCHER_QR_ENABLED', 'false')
    expect(voucherQrEnabled()).toBe(false)
    vi.stubEnv('VOUCHER_QR_ENABLED', '1')
    expect(voucherQrEnabled()).toBe(false)
  })

  it('is on only for true', () => {
    vi.stubEnv('VOUCHER_QR_ENABLED', 'true')
    expect(voucherQrEnabled()).toBe(true)
  })

  it('off: the printed card gets no QR and the email gets no QR address', async () => {
    vi.stubEnv('VOUCHER_QR_ENABLED', '')
    expect(await cardQrDataUri(CODE)).toBeNull()
    expect(voucherQrUrl('https://management.example.com', CODE)).toBeNull()
  })

  it('on: the printed card gets a PNG data URI and the email gets the image address', async () => {
    vi.stubEnv('VOUCHER_QR_ENABLED', 'true')
    expect((await cardQrDataUri(CODE)) ?? '').toMatch(/^data:image\/png;base64,/)
    expect(voucherQrUrl('https://management.example.com', CODE)).toBe(`https://management.example.com/api/vouchers/qr/${CODE}`)
  })

  it('on: a voucher with no code still gets no QR', async () => {
    vi.stubEnv('VOUCHER_QR_ENABLED', 'true')
    expect(await cardQrDataUri(null)).toBeNull()
  })
})
