import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// VOUCHER_QR_ENABLED is read through src/lib/env.ts at load (LA18), so the switch is set here.
const qrSwitch = vi.hoisted(() => ({ on: false }))
vi.mock('@/lib/vouchers/qr-switch', () => ({ voucherQrEnabled: () => qrSwitch.on }))

import type { MarketingContent } from '../registry'
import { voucherQrUrl, withVoucherExtras } from '../voucher-extras'

const CODE = '0123456789abcdef0123456789abcdef'

const content = (cardData: Record<string, unknown> = {}): MarketingContent =>
  ({
    blocks: [
      { type: 'text_block', data: { body: 'Hello' } },
      { type: 'voucher_card', data: { number: 'AN-2611-0042', ...cardData } },
    ],
  }) as unknown as MarketingContent

describe('voucherQrUrl', () => {
  // The QR is behind VOUCHER_QR_ENABLED, off by default (LA16); these cases are the switch on.
  beforeEach(() => {
    qrSwitch.on = true
  })
  afterEach(() => {
    qrSwitch.on = false
  })

  it('builds the public image address from the app address and the code', () => {
    expect(voucherQrUrl('https://management.example.com', CODE)).toBe(`https://management.example.com/api/vouchers/qr/${CODE}`)
    expect(voucherQrUrl('https://management.example.com///', CODE)).toBe(`https://management.example.com/api/vouchers/qr/${CODE}`)
  })

  it.each([[null], [undefined], [''], ['ABC'], [CODE.toUpperCase()], [`${CODE}0`]])('gives null for %s', (code) => {
    expect(voucherQrUrl('https://management.example.com', code as string | null | undefined)).toBeNull()
  })
})

describe('withVoucherExtras', () => {
  it('puts the address and the rules on the voucher card only', () => {
    const merged = withVoucherExtras(content(), { qrUrl: 'https://x.test/q.png', rulesText: 'Only on: Mains.' })
    expect(merged.blocks[0]).toEqual({ type: 'text_block', data: { body: 'Hello' } })
    expect(merged.blocks[1].data).toMatchObject({ number: 'AN-2611-0042', qr_url: 'https://x.test/q.png', rules_text: 'Only on: Mains.' })
  })

  it('does not overwrite what the stored campaign already says', () => {
    const merged = withVoucherExtras(content({ qr_url: 'https://own.test/q.png' }), { qrUrl: 'https://x.test/q.png', rulesText: null })
    expect(merged.blocks[1].data).toMatchObject({ qr_url: 'https://own.test/q.png' })
  })

  it('leaves the content as it was when there is nothing to add, and does not change the input', () => {
    const original = content()
    expect(withVoucherExtras(original, { qrUrl: null, rulesText: '  ' })).toBe(original)
    withVoucherExtras(original, { qrUrl: 'https://x.test/q.png' })
    expect(original.blocks[1].data).toEqual({ number: 'AN-2611-0042' })
  })
})
