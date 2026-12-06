// The voucher's own QR code (A14). The QR holds 'ANV1-' followed by the voucher's random code
// (32 lower-case hex characters, 128 bits, vouchers.qr_code), never the voucher number, so a QR
// cannot be made from a guessed number. The till reads it and looks the voucher up by it.

import QRCode from 'qrcode'

import { voucherQrEnabled } from './qr-switch'

export const QR_PREFIX = 'ANV1-'

const CODE_PATTERN = /^[0-9a-f]{32}$/
const PAYLOAD_PATTERN = /^ANV1-([0-9a-f]{32})$/i

/** The text a voucher's QR carries. */
export function qrPayload(code: string): string {
  return `${QR_PREFIX}${code}`
}

/** True for a bare code: exactly 32 lower-case hex characters. */
export function isQrCode(value: string): boolean {
  return CODE_PATTERN.test(value)
}

/**
 * The code inside scanned text, or null. Accepts `ANV1-` plus 32 hex characters in any case,
 * with surrounding spaces and a trailing carriage return or line feed from a keyboard scanner.
 * A voucher number, another prefix or any other length of code is refused.
 */
export function parseQrPayload(text: string): string | null {
  if (typeof text !== 'string') return null
  const match = PAYLOAD_PATTERN.exec(text.trim())
  return match ? match[1].toLowerCase() : null
}

const IMAGE_OPTIONS = {
  errorCorrectionLevel: 'M' as const,
  margin: 6,
  width: 512,
}

/** The QR as a `data:image/png;base64,...` URI, for the printed card. */
export async function qrDataUri(code: string): Promise<string> {
  return QRCode.toDataURL(qrPayload(code), IMAGE_OPTIONS)
}

/** The QR as PNG bytes, for the voucher email's image route. */
export async function qrPng(code: string): Promise<Buffer> {
  return QRCode.toBuffer(qrPayload(code), { ...IMAGE_OPTIONS, type: 'png' })
}

/**
 * The QR for a printed card: a data URI, or null when the switch (VOUCHER_QR_ENABLED) is off or the
 * voucher has no code. Null prints the card exactly as it was before the QR existed.
 */
export async function cardQrDataUri(code: string | null | undefined): Promise<string | null> {
  if (!voucherQrEnabled() || !code) return null
  return qrDataUri(code)
}
