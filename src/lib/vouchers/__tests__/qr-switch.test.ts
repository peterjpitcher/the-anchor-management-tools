import { afterEach, describe, expect, it, vi } from 'vitest'

// The switch is read through the app's env module (src/lib/env.ts), like the other switches (LA18, A7).
const envState = vi.hoisted(() => ({ VOUCHER_QR_ENABLED: undefined as string | undefined }))
vi.mock('@/lib/env', () => ({ env: envState }))

import { voucherQrEnabled } from '../qr-switch'
import { cardQrDataUri } from '../qr'
import { voucherQrUrl } from '@/lib/email/marketing/voucher-extras'

const CODE = '0123456789abcdef0123456789abcdef'

afterEach(() => {
  envState.VOUCHER_QR_ENABLED = undefined
  vi.unstubAllEnvs()
})

describe('the voucher QR switch (VOUCHER_QR_ENABLED)', () => {
  it('is off when unset, empty or anything but the word true', () => {
    expect(voucherQrEnabled()).toBe(false)
    for (const value of ['', 'false', '1', 'TRUE']) {
      envState.VOUCHER_QR_ENABLED = value
      expect(voucherQrEnabled()).toBe(false)
    }
  })

  it('is on only for true', () => {
    envState.VOUCHER_QR_ENABLED = 'true'
    expect(voucherQrEnabled()).toBe(true)
  })

  it('reads the env module, not process.env (LA18, A7)', () => {
    vi.stubEnv('VOUCHER_QR_ENABLED', 'true')
    expect(voucherQrEnabled()).toBe(false)
    envState.VOUCHER_QR_ENABLED = 'true'
    vi.stubEnv('VOUCHER_QR_ENABLED', '')
    expect(voucherQrEnabled()).toBe(true)
  })

  it('off: the printed card gets no QR and the email gets no QR address', async () => {
    envState.VOUCHER_QR_ENABLED = ''
    expect(await cardQrDataUri(CODE)).toBeNull()
    expect(voucherQrUrl('https://management.example.com', CODE)).toBeNull()
  })

  it('on: the printed card gets a PNG data URI and the email gets the image address', async () => {
    envState.VOUCHER_QR_ENABLED = 'true'
    expect((await cardQrDataUri(CODE)) ?? '').toMatch(/^data:image\/png;base64,/)
    expect(voucherQrUrl('https://management.example.com', CODE)).toBe(`https://management.example.com/api/vouchers/qr/${CODE}`)
  })

  it('on: a voucher with no code still gets no QR', async () => {
    envState.VOUCHER_QR_ENABLED = 'true'
    expect(await cardQrDataUri(null)).toBeNull()
  })
})
