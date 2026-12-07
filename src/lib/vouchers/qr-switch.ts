// The switch for the voucher QR on printed cards and return-visit emails (A14). Off unless
// VOUCHER_QR_ENABLED is exactly "true". Off means the card and the email are exactly as they were
// before the QR existed. It does not touch the till's lookup by QR or the QR image route.
// Read through the app's env module (src/lib/env.ts) like the other switches (LA18), so a change
// takes effect with the next deployment.

import { env } from '@/lib/env'

/** True only when VOUCHER_QR_ENABLED is the word `true`. */
export function voucherQrEnabled(): boolean {
  return env.VOUCHER_QR_ENABLED === 'true'
}
