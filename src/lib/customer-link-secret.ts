/**
 * The key the customer-facing link tokens are signed with: the private booking portal
 * (src/lib/private-bookings/booking-token.ts) and the invoice payment page
 * (src/lib/invoices/invoice-token.ts). One secret to rotate for customer links.
 *
 * PRIVATE_BOOKING_TOKEN_SECRET is the intended home. CRON_SECRET stays as the fallback so links
 * already in customers' inboxes keep verifying until the dedicated variable is set (setting it
 * to a fresh value stops the old links working; customers then need a re-sent link).
 *
 * Outside production a fixed development key is used when neither is set. In production that
 * would let anyone mint a valid link, so it throws instead.
 */
export function getCustomerLinkSigningSecret(): string {
  const secret = process.env.PRIVATE_BOOKING_TOKEN_SECRET || process.env.CRON_SECRET
  if (secret) return secret
  if (process.env.NODE_ENV === 'production') {
    throw new Error('PRIVATE_BOOKING_TOKEN_SECRET (or CRON_SECRET) must be set to sign customer links')
  }
  return 'dev-secret'
}
