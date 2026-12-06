// The switch for the voucher QR on printed cards and return-visit emails (A14). Off unless
// VOUCHER_QR_ENABLED is exactly "true". Off means the card and the email are exactly as they were
// before the QR existed. It does not touch the till's lookup by QR or the QR image route.

/** True only when VOUCHER_QR_ENABLED is the word `true`. Read on each call so a change needs no code. */
export function voucherQrEnabled(): boolean {
  return process.env.VOUCHER_QR_ENABLED === 'true'
}
