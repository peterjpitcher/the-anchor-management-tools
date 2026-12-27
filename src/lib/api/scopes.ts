/**
 * Every permission an API key can hold. This is the one list.
 *
 * Two things read it:
 *
 * 1. `withApiAuth` types its required permissions as `ApiKeyScope`, so a route
 *    that asks for a scope missing from here does not compile.
 * 2. The API keys screen builds its tick boxes from `API_KEY_SCOPE_OPTIONS`, so
 *    every scope a route can ask for can be granted from the screen.
 *
 * The screen used to keep its own hand-typed list. It fell behind the routes by
 * six scopes the public website's key depends on (the three parking ones,
 * `write:recruitment`, `write:marketing_conversions` and `write:ops_alerts`), so
 * a replacement website key issued from the screen would have broken parking,
 * dropped job applications and silenced payment failure alerts with no error
 * anywhere. `tests/api/apiKeyScopes.test.ts` fails if a route names a scope this
 * list lacks, or if `usedByRoutes` stops matching what the routes ask for.
 *
 * This file is imported by a client component. Keep it free of server imports.
 */

interface ApiKeyScopeDefinition {
  value: string
  label: string
  /** False when no route asks for the scope today. Kept so existing keys that hold it still show it. */
  usedByRoutes: boolean
}

const SCOPE_DEFINITIONS = [
  { value: 'read:events', label: 'Read Events', usedByRoutes: true },
  // Gates GET /api/events/{id}/artwork, the only route that emits the story and
  // print-poster URLs. A replacement key created without it leaves artwork
  // import reporting "unavailable" while every other check stays green.
  { value: 'read:events:artwork', label: 'Read Event Artwork', usedByRoutes: true },
  { value: 'read:menu', label: 'Read Menu', usedByRoutes: true },
  { value: 'read:table_bookings', label: 'Read Table Bookings', usedByRoutes: true },
  { value: 'read:customers', label: 'Read Customers', usedByRoutes: true },
  // GET /api/widget/bookings-today: today's table bookings as counts, times and party sizes, and
  // tomorrow's counts only, with no personal data.
  { value: 'read:bookings_summary', label: "Read today's booking count and times, and tomorrow's count (desktop widget)", usedByRoutes: true },
  // Table, event and private hire bookings and enquiries made from the website.
  { value: 'create:bookings', label: 'Create Bookings', usedByRoutes: true },
  { value: 'payments:capture', label: 'Capture Payments', usedByRoutes: true },
  { value: 'parking:view', label: 'Parking: View Rates and Bookings', usedByRoutes: true },
  { value: 'parking:availability', label: 'Parking: Check Availability', usedByRoutes: true },
  { value: 'parking:create', label: 'Parking: Create Bookings and Take Payment', usedByRoutes: true },
  { value: 'write:recruitment', label: 'Write Job Applications', usedByRoutes: true },
  { value: 'write:marketing_conversions', label: 'Write Marketing Conversions', usedByRoutes: true },
  // POST /api/marketing/meta-ads-link and /api/marketing/social-post-links: create short links
  // (per-ad and per-post variants) for CheersAI. Held by name; the '*' wildcard does not open it.
  // Until the CheersAI key is reissued with it, those routes still accept read:events plus
  // read:menu and log a warning each time (src/lib/api/marketing-links-scope.ts).
  { value: 'write:marketing_links', label: 'Write Marketing Short Links (CheersAI)', usedByRoutes: true },
  // POST /api/website/payment-failure-alert, which texts the pub's alert number, and
  // POST /api/website/booking-funnel, which records refused website bookings and form signals.
  { value: 'write:ops_alerts', label: 'Send Operations Alerts', usedByRoutes: true },
  // POST /api/mcp: the agent bridge, which acts as the owner's own account and can therefore do
  // anything he can in the app. Never granted by the '*' wildcard: it has to be ticked by name.
  { value: 'mcp:full', label: 'Agent Access (MCP): act as the owner, full access', usedByRoutes: true },
  // POST /api/mcp/takings: the takings widget on the owner's iPhone. Sales totals and targets only,
  // never the rest of the app. Never granted by the '*' wildcard: it has to be ticked by name.
  { value: 'read:takings', label: 'Takings: Read Sales Totals Only (iPhone widget)', usedByRoutes: true },
  // GET /api/till/trading-days: opening hours and daily sales targets for the till (OJ-EPOS). Held
  // by name on the till's key only; the '*' wildcard does not open it.
  { value: 'read:till_trading_days', label: 'Till: Read Opening Hours and Sales Targets', usedByRoutes: true },
  // GET /api/till/tables: the pub's tables and their areas, for the till (OJ-EPOS). Held by name
  // on the till's key only; the '*' wildcard does not open it.
  { value: 'read:till_tables', label: 'Till: Read Tables and Areas', usedByRoutes: true },
  // /api/till/foh/*: the till (OJ-EPOS) works the FOH screens' routes as the shared FOH login
  // (TILL_FOH_USER_ID), so it can do exactly what that login can. Never granted by the '*'
  // wildcard: it carries guest phone numbers and can send texts, so it has to be ticked by name.
  { value: 'till:foh', label: 'Till: Front of House, acting as the shared FOH login', usedByRoutes: true },
  // GET /api/till/staff: current staff, their till roles and their timeclock PIN hashes, for the
  // till's sign-in. A 4 digit PIN behind its hash can be recovered by trying 10,000 values, so this
  // is never granted by the '*' wildcard: it has to be ticked by name, on the till's key only.
  { value: 'read:till_staff', label: 'Till: Read Staff and PIN Hashes', usedByRoutes: true },
  // POST /api/till/staff/{id}/pin: a first PIN chosen at the till, for someone who has none yet.
  // Never granted by the '*' wildcard.
  { value: 'write:till_staff_pin', label: 'Till: Set a First Timeclock PIN', usedByRoutes: true },
  // POST /api/till/staff/{id}/clock: clock in and out from the till, which has checked the PIN
  // itself. Never granted by the '*' wildcard: the key is the identity check.
  { value: 'write:till_staff_clock', label: 'Till: Clock Staff In and Out', usedByRoutes: true },
  // POST /api/till/alerts: the till (OJ-EPOS) asks this app to email, and for two checks text, a fault
  // it has found. Held by name on the till's key only; the '*' wildcard does not open it, so the
  // website's key can never send a till alert.
  { value: 'write:till_alerts', label: 'Till: Send Till Alerts', usedByRoutes: true },
  // GET and PUT /api/till/cashups/{session_date}: the till's end of day count reaches this app, and
  // the till reads back what this app holds for a date. Both are held by name on the till's key
  // only; the '*' wildcard does not open them.
  { value: 'read:till_cashup', label: 'Till: Read Cash-up Status', usedByRoutes: true },
  { value: 'write:till_cashup', label: 'Till: Write Cash-up', usedByRoutes: true },
  // POST /api/till/purchase-orders/send: the till (OJ-EPOS) asks this app to email a supplier order
  // from the pub's mailbox. Held by name on the till's key only; the '*' wildcard does not open it.
  // Whether anything reaches a supplier is the switch TILL_SUPPLIER_EMAIL_MODE (off, test, live).
  { value: 'write:till_purchase_orders', label: 'Till: Email Supplier Orders', usedByRoutes: true },
  // POST /api/till/report-emails/send: the till (OJ-EPOS) hands this app a finished cash-up or weekly
  // sales email to send from the pub's mailbox, so the till holds no mail secret. Held by name on the
  // till's key only; the '*' wildcard does not open it. TILL_REPORT_EMAIL_MODE decides where it goes.
  { value: 'write:till_report_emails', label: 'Till: Send Report Emails', usedByRoutes: true },
  // /api/till/bill-payments/*: a customer pays part of a bill on their own phone (OJ-EPOS bill page).
  // This app creates and captures the Stripe PaymentIntent, cancels or refunds it and keeps its own record in
  // till_bill_payments, never in `payments`, so the till records the money once. Held by name on the
  // till's key only; the '*' wildcard does not open it, so the website's key can never take or
  // refund a till bill payment.
  { value: 'write:till_bill_payments', label: 'Till: Take and Refund Bill Payments (Stripe)', usedByRoutes: true },
  { value: 'write:events', label: 'Write Events', usedByRoutes: false },
  { value: 'write:performers', label: 'Write Performers', usedByRoutes: false },
  { value: 'write:menu', label: 'Write Menu', usedByRoutes: false },
  { value: 'read:business', label: 'Read Business Info', usedByRoutes: false },
  { value: 'write:table_bookings', label: 'Write Table Bookings', usedByRoutes: false },
  { value: 'write:customers', label: 'Write Customers', usedByRoutes: false },
  { value: 'write:bookings', label: 'Write Bookings', usedByRoutes: false },
] as const satisfies readonly ApiKeyScopeDefinition[]

/** Holds every scope at once. Granted from the screen, never asked for by a route. */
export const API_KEY_WILDCARD_SCOPE = '*'

export type ApiKeyScope = (typeof SCOPE_DEFINITIONS)[number]['value']

export const API_KEY_SCOPES: readonly ApiKeyScopeDefinition[] = SCOPE_DEFINITIONS

export interface ApiKeyScopeOption {
  value: string
  label: string
}

const UNUSED_SUFFIX = ' (no route uses this)'

/** The tick boxes on the API keys screen, in the order they are shown. */
export const API_KEY_SCOPE_OPTIONS: readonly ApiKeyScopeOption[] = [
  ...SCOPE_DEFINITIONS.map((scope) => ({
    value: scope.value,
    label: scope.usedByRoutes ? scope.label : `${scope.label}${UNUSED_SUFFIX}`,
  })),
  { value: API_KEY_WILDCARD_SCOPE, label: 'All Permissions' },
]

export function isKnownApiKeyScope(value: string): value is ApiKeyScope {
  return SCOPE_DEFINITIONS.some((scope) => scope.value === value)
}

/**
 * Scopes only a super admin may grant from the API keys screen: the agent bridge, the takings
 * widget and every till scope. Each one acts as a person or reaches money, staff PINs or guest
 * phone numbers, so holding settings:manage is not enough to hand one out.
 */
export function isSuperAdminOnlyScope(value: string): boolean {
  return value === 'mcp:full' || value === 'read:takings' || value.startsWith('till:') || /^(read|write):till_/.test(value)
}

/** Every value the screen may store: the defined scopes plus the wildcard. */
export function isGrantableApiKeyScope(value: string): boolean {
  return value === API_KEY_WILDCARD_SCOPE || isKnownApiKeyScope(value)
}

export const API_KEY_RATE_LIMIT_MIN = 1
export const API_KEY_RATE_LIMIT_MAX = 100_000
