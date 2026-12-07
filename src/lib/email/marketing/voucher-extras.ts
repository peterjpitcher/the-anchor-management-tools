import type { MarketingContent } from './registry'
import { voucherQrEnabled } from '@/lib/vouchers/qr-switch'

/**
 * What a voucher email takes from the voucher itself at send time (A14), kept out of the stored
 * campaign so a campaign made before the QR existed still shows it: the address of the voucher's
 * QR image, and the till rules in words. Pure.
 */

const QR_CODE = /^[0-9a-f]{32}$/

/** The public address of a voucher's QR image, or null when the switch (VOUCHER_QR_ENABLED) is off or the code is not 32 lower-case hex characters. */
export function voucherQrUrl(appUrl: string, code: string | null | undefined): string | null {
  if (!voucherQrEnabled() || !code || !QR_CODE.test(code)) return null
  return `${appUrl.replace(/\/+$/, '')}/api/vouchers/qr/${code}`
}

export interface VoucherExtras {
  qrUrl?: string | null
  rulesText?: string | null
}

/**
 * The content with the QR address and the rules put on every voucher card that does not already
 * carry its own. A value that is missing leaves the card as it was, so a voucher with no code or
 * no rules still sends.
 */
export function withVoucherExtras(content: MarketingContent, extras: VoucherExtras): MarketingContent {
  const qrUrl = extras.qrUrl?.trim() || null
  const rulesText = extras.rulesText?.trim() || null
  if (!qrUrl && !rulesText) return content

  return {
    ...content,
    blocks: content.blocks.map((block) => {
      if (block.type !== 'voucher_card') return block
      const data = { ...(block.data as Record<string, unknown>) }
      if (qrUrl && data.qr_url === undefined) data.qr_url = qrUrl
      if (rulesText && data.rules_text === undefined) data.rules_text = rulesText
      return { ...block, data }
    }),
  }
}
