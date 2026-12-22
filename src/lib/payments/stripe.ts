import crypto from 'crypto'

const STRIPE_API_BASE_URL = 'https://api.stripe.com/v1'
const STRIPE_CHECKOUT_MINIMUM_WINDOW_MS = 31 * 60 * 1000
const STRIPE_CHECKOUT_MAX_WINDOW_MS = 24 * 60 * 60 * 1000
const STRIPE_CHECKOUT_MAX_SAFETY_BUFFER_MS = 60 * 1000

export type StripeCheckoutSession = {
  id: string
  url: string | null
  payment_intent?: string | null
  setup_intent?: string | null
  status?: string | null
  payment_status?: string | null
  amount_total?: number | null
  currency?: string | null
  metadata?: Record<string, string>
}

export type StripeRefund = {
  id: string
  status: string | null
  amount: number | null
  currency: string | null
  payment_intent: string | null
}

type CreateStripeCheckoutSessionInput = {
  idempotencyKey: string
  successUrl: string
  cancelUrl: string
  bookingId: string
  eventId: string
  quantity: number
  unitAmountMinor: number
  currency: string
  productName: string
  tokenHash: string
  expiresAtUnix?: number
  metadata?: Record<string, string>
}

type CreateStripeTableDepositCheckoutSessionInput = {
  idempotencyKey: string
  successUrl: string
  cancelUrl: string
  tableBookingId: string
  customerId: string
  quantity: number
  unitAmountMinor: number
  currency: string
  productName: string
  tokenHash: string
  expiresAtUnix?: number
  metadata?: Record<string, string>
}

type StripeCustomer = {
  id: string
}

type StripeCheckoutExpiryOptions = {
  nowMs?: number
}

export function computeStripeCheckoutExpiresAtUnix(
  holdExpiresAtIso: string | null | undefined,
  options: StripeCheckoutExpiryOptions = {}
): number | undefined {
  if (!holdExpiresAtIso) {
    return undefined
  }

  const holdExpiryMs = Date.parse(holdExpiresAtIso)
  if (!Number.isFinite(holdExpiryMs)) {
    return undefined
  }

  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
  const maxAllowedExpiryMs = nowMs + STRIPE_CHECKOUT_MAX_WINDOW_MS - STRIPE_CHECKOUT_MAX_SAFETY_BUFFER_MS
  const effectiveExpiryMs = Math.min(holdExpiryMs, maxAllowedExpiryMs)

  if (effectiveExpiryMs - nowMs < STRIPE_CHECKOUT_MINIMUM_WINDOW_MS) {
    return undefined
  }

  return Math.floor(effectiveExpiryMs / 1000)
}

function getStripeSecretKey(): string {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY?.trim()
  if (!stripeSecretKey) {
    throw new Error('STRIPE_SECRET_KEY is not configured')
  }
  return stripeSecretKey
}

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim())
}

function sanitizeCustomerName(input?: string | null): string | null {
  if (!input) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  return trimmed.slice(0, 80)
}

function sanitizePhone(input?: string | null): string | null {
  if (!input) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  return trimmed.slice(0, 32)
}

function normalizeCurrency(currency: string): string {
  const normalized = currency.trim().toLowerCase()
  return normalized.length > 0 ? normalized : 'gbp'
}

function sanitizeProductName(input: string): string {
  const trimmed = input.trim()
  if (trimmed.length === 0) return 'Event booking'
  return trimmed.slice(0, 120)
}

async function createStripeCheckoutSession(
  input: CreateStripeCheckoutSessionInput
): Promise<StripeCheckoutSession> {
  const secretKey = getStripeSecretKey()

  if (!Number.isFinite(input.unitAmountMinor) || input.unitAmountMinor <= 0) {
    throw new Error('Stripe unit amount must be a positive integer')
  }

  if (!Number.isFinite(input.quantity) || input.quantity < 1) {
    throw new Error('Stripe quantity must be at least 1')
  }

  const params = new URLSearchParams()
  params.set('mode', 'payment')
  params.set('payment_method_types[0]', 'card')
  params.set('success_url', input.successUrl)
  params.set('cancel_url', input.cancelUrl)
  params.set('client_reference_id', input.bookingId)

  params.set('line_items[0][price_data][currency]', normalizeCurrency(input.currency))
  params.set('line_items[0][price_data][unit_amount]', String(Math.trunc(input.unitAmountMinor)))
  params.set('line_items[0][price_data][product_data][name]', sanitizeProductName(input.productName))
  params.set('line_items[0][quantity]', String(Math.trunc(input.quantity)))

  const metadata = {
    event_booking_id: input.bookingId,
    event_id: input.eventId,
    token_hash: input.tokenHash,
    ...(input.metadata || {})
  }

  for (const [key, value] of Object.entries(metadata)) {
    params.set(`metadata[${key}]`, value)
  }

  if (input.expiresAtUnix && Number.isFinite(input.expiresAtUnix)) {
    params.set('expires_at', String(Math.trunc(input.expiresAtUnix)))
  }

  const response = await fetch(`${STRIPE_API_BASE_URL}/checkout/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': input.idempotencyKey
    },
    body: params.toString()
  })

  const rawText = await response.text()
  let payload: any = null

  try {
    payload = rawText ? JSON.parse(rawText) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const details = payload?.error?.message || rawText || `Stripe API error (${response.status})`
    throw new Error(details)
  }

  if (!payload?.id || typeof payload.id !== 'string') {
    throw new Error('Stripe checkout session response missing id')
  }

  return {
    id: payload.id,
    url: typeof payload.url === 'string' ? payload.url : null,
    payment_intent: typeof payload.payment_intent === 'string' ? payload.payment_intent : null,
    setup_intent: typeof payload.setup_intent === 'string' ? payload.setup_intent : null,
    status: typeof payload.status === 'string' ? payload.status : null,
    payment_status: typeof payload.payment_status === 'string' ? payload.payment_status : null,
    amount_total: typeof payload.amount_total === 'number' ? payload.amount_total : null,
    currency: typeof payload.currency === 'string' ? payload.currency : null,
    metadata: typeof payload.metadata === 'object' && payload.metadata !== null ? payload.metadata : undefined
  }
}

export async function createStripeTableDepositCheckoutSession(
  input: CreateStripeTableDepositCheckoutSessionInput
): Promise<StripeCheckoutSession> {
  const secretKey = getStripeSecretKey()

  if (!Number.isFinite(input.unitAmountMinor) || input.unitAmountMinor <= 0) {
    throw new Error('Stripe unit amount must be a positive integer')
  }

  if (!Number.isFinite(input.quantity) || input.quantity < 1) {
    throw new Error('Stripe quantity must be at least 1')
  }

  const params = new URLSearchParams()
  params.set('mode', 'payment')
  params.set('payment_method_types[0]', 'card')
  params.set('success_url', input.successUrl)
  params.set('cancel_url', input.cancelUrl)
  params.set('client_reference_id', input.tableBookingId)

  params.set('line_items[0][price_data][currency]', normalizeCurrency(input.currency))
  params.set('line_items[0][price_data][unit_amount]', String(Math.trunc(input.unitAmountMinor)))
  params.set('line_items[0][price_data][product_data][name]', sanitizeProductName(input.productName))
  params.set('line_items[0][quantity]', String(Math.trunc(input.quantity)))

  const metadata = {
    payment_kind: 'table_deposit',
    table_booking_id: input.tableBookingId,
    customer_id: input.customerId,
    token_hash: input.tokenHash,
    ...(input.metadata || {})
  }

  for (const [key, value] of Object.entries(metadata)) {
    params.set(`metadata[${key}]`, value)
  }

  if (input.expiresAtUnix && Number.isFinite(input.expiresAtUnix)) {
    params.set('expires_at', String(Math.trunc(input.expiresAtUnix)))
  }

  const response = await fetch(`${STRIPE_API_BASE_URL}/checkout/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': input.idempotencyKey
    },
    body: params.toString()
  })

  const rawText = await response.text()
  let payload: any = null

  try {
    payload = rawText ? JSON.parse(rawText) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const details = payload?.error?.message || rawText || `Stripe API error (${response.status})`
    throw new Error(details)
  }

  if (!payload?.id || typeof payload.id !== 'string') {
    throw new Error('Stripe checkout session response missing id')
  }

  return {
    id: payload.id,
    url: typeof payload.url === 'string' ? payload.url : null,
    payment_intent: typeof payload.payment_intent === 'string' ? payload.payment_intent : null,
    setup_intent: typeof payload.setup_intent === 'string' ? payload.setup_intent : null,
    status: typeof payload.status === 'string' ? payload.status : null,
    payment_status: typeof payload.payment_status === 'string' ? payload.payment_status : null,
    amount_total: typeof payload.amount_total === 'number' ? payload.amount_total : null,
    currency: typeof payload.currency === 'string' ? payload.currency : null,
    metadata: typeof payload.metadata === 'object' && payload.metadata !== null ? payload.metadata : undefined
  }
}

async function createStripeCustomer(input: {
  idempotencyKey: string
  name?: string | null
  phone?: string | null
  metadata?: Record<string, string>
}): Promise<StripeCustomer> {
  const secretKey = getStripeSecretKey()
  const params = new URLSearchParams()
  const safeName = sanitizeCustomerName(input.name)
  const safePhone = sanitizePhone(input.phone)

  if (safeName) {
    params.set('name', safeName)
  }
  if (safePhone) {
    params.set('phone', safePhone)
  }
  if (input.metadata) {
    for (const [key, value] of Object.entries(input.metadata)) {
      params.set(`metadata[${key}]`, value)
    }
  }

  const response = await fetch(`${STRIPE_API_BASE_URL}/customers`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': input.idempotencyKey
    },
    body: params.toString()
  })

  const rawText = await response.text()
  let payload: any = null
  try {
    payload = rawText ? JSON.parse(rawText) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const details = payload?.error?.message || rawText || `Stripe customer API error (${response.status})`
    throw new Error(details)
  }

  if (!payload?.id || typeof payload.id !== 'string') {
    throw new Error('Stripe customer response missing id')
  }

  return { id: payload.id }
}

type StripeSignatureValue = {
  timestamp: number
  signatures: string[]
}

function parseStripeSignatureHeader(headerValue: string): StripeSignatureValue | null {
  const components = headerValue
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)

  let timestamp: number | null = null
  const signatures: string[] = []

  for (const component of components) {
    const [key, value] = component.split('=', 2)
    if (!key || !value) {
      continue
    }

    if (key === 't') {
      const parsedTimestamp = Number.parseInt(value, 10)
      if (Number.isFinite(parsedTimestamp)) {
        timestamp = parsedTimestamp
      }
      continue
    }

    if (key === 'v1') {
      signatures.push(value)
    }
  }

  if (!timestamp || signatures.length === 0) {
    return null
  }

  return { timestamp, signatures }
}

function secureHexEquals(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false
  }

  try {
    return crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
  } catch {
    return false
  }
}

export function verifyStripeWebhookSignature(
  payload: string,
  signatureHeader: string | null,
  webhookSecret: string,
  toleranceSeconds = 300
): boolean {
  if (!signatureHeader || !webhookSecret) {
    return false
  }

  const parsed = parseStripeSignatureHeader(signatureHeader)
  if (!parsed) {
    return false
  }

  const ageSeconds = Math.floor(Date.now() / 1000) - parsed.timestamp
  if (Math.abs(ageSeconds) > toleranceSeconds) {
    return false
  }

  const signedPayload = `${parsed.timestamp}.${payload}`
  const expectedSignature = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload, 'utf8')
    .digest('hex')

  return parsed.signatures.some((candidate) => secureHexEquals(candidate, expectedSignature))
}

export async function expireStripeCheckoutSession(sessionId: string): Promise<void> {
  const secretKey = getStripeSecretKey()
  const sessionIdTrimmed = sessionId.trim()
  if (!sessionIdTrimmed) {
    throw new Error('Stripe checkout session ID is required to expire a session')
  }

  const response = await fetch(`${STRIPE_API_BASE_URL}/checkout/sessions/${encodeURIComponent(sessionIdTrimmed)}/expire`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  })

  if (!response.ok) {
    const rawText = await response.text()
    let payload: any = null
    try {
      payload = rawText ? JSON.parse(rawText) : null
    } catch {
      payload = null
    }
    const details = payload?.error?.message || rawText || `Stripe expire session API error (${response.status})`
    throw new Error(details)
  }
}

type CreateStripeRefundInput = {
  paymentIntentId: string
  amountMinor?: number
  reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer'
  metadata?: Record<string, string>
  idempotencyKey?: string
}

export async function createStripeRefund(input: CreateStripeRefundInput): Promise<StripeRefund> {
  const secretKey = getStripeSecretKey()
  if (!input.paymentIntentId || input.paymentIntentId.trim().length === 0) {
    throw new Error('Stripe refund requires payment intent id')
  }

  const params = new URLSearchParams()
  params.set('payment_intent', input.paymentIntentId.trim())

  if (typeof input.amountMinor === 'number') {
    if (!Number.isFinite(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('Stripe refund amount must be a positive integer')
    }
    params.set('amount', String(Math.trunc(input.amountMinor)))
  }

  if (input.reason) {
    params.set('reason', input.reason)
  }

  if (input.metadata) {
    for (const [key, value] of Object.entries(input.metadata)) {
      params.set(`metadata[${key}]`, value)
    }
  }

  const response = await fetch(`${STRIPE_API_BASE_URL}/refunds`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : {})
    },
    body: params.toString()
  })

  const rawText = await response.text()
  let payload: any = null
  try {
    payload = rawText ? JSON.parse(rawText) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const details = payload?.error?.message || rawText || `Stripe refund API error (${response.status})`
    throw new Error(details)
  }

  if (!payload?.id || typeof payload.id !== 'string') {
    throw new Error('Stripe refund response missing id')
  }

  return {
    id: payload.id,
    status: typeof payload.status === 'string' ? payload.status : null,
    amount: typeof payload.amount === 'number' ? payload.amount : null,
    currency: typeof payload.currency === 'string' ? payload.currency : null,
    payment_intent: typeof payload.payment_intent === 'string' ? payload.payment_intent : null
  }
}

// ---------------------------------------------------------------------------------------------
// Till bill payments (OJ-EPOS slices L24 and A18): a customer pays part of a bill on their phone.
// The PaymentIntent is made here with manual capture, the phone authorises it with Stripe.js, and
// the capture is a separate call, so nothing is taken until the till has locked the order.
// ---------------------------------------------------------------------------------------------

/** What this app reads from a Stripe PaymentIntent for a till bill payment (unknown fields are ignored). */
export type StripePaymentIntent = {
  id: string
  status: string | null
  amount: number | null
  amount_received: number | null
  amount_capturable: number | null
  currency: string | null
  client_secret: string | null
  metadata: Record<string, string>
  latest_charge: StripeCharge | null
}

type StripeCharge = {
  id: string
  amount: number | null
  currency: string | null
  /** The Stripe fee in the balance transaction's currency's minor unit, when Stripe has made one. */
  fee: number | null
  feeCurrency: string | null
}

/**
 * A failed Stripe call. `status` is the HTTP status (0 when nothing answered: a timeout or a network
 * failure), so callers can tell Stripe refusing a request (4xx) from Stripe or the network failing
 * (5xx, 429, 0). Only the former can ever be a statement about the customer's card.
 */
export class StripeApiError extends Error {
  readonly status: number
  readonly code: string | null
  readonly declineCode: string | null

  constructor(action: string, status: number, code: string | null, message: string, declineCode: string | null = null) {
    super(`Stripe ${action} failed (${status}${code ? ` ${code}` : ''}): ${message}`)
    this.name = 'StripeApiError'
    this.status = status
    this.code = code
    this.declineCode = declineCode
  }

  /** True when Stripe could not be reached or did not answer properly: never a verdict on the card. */
  get isOutage(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

/** The publishable key (public, shown to the browser). Throws when unset or not a publishable key. */
export function getStripePublishableKey(): string {
  const key = process.env.STRIPE_PUBLISHABLE_KEY?.trim()
  if (!key) throw new Error('STRIPE_PUBLISHABLE_KEY is not configured')
  // A secret key here would be handed to a browser: refuse anything that is not a publishable key.
  if (!key.startsWith('pk_')) throw new Error('STRIPE_PUBLISHABLE_KEY is not a publishable key')
  return key
}

const STRIPE_REQUEST_TIMEOUT_MS = 20_000

function readCharge(value: unknown): StripeCharge | null {
  if (!value || typeof value !== 'object') return null
  const charge = value as Record<string, any> // any: Stripe's charge body is untyped here, as everywhere in this file
  if (typeof charge.id !== 'string') return null
  const balance = charge.balance_transaction && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null
  return {
    id: charge.id,
    amount: typeof charge.amount === 'number' ? charge.amount : null,
    currency: typeof charge.currency === 'string' ? charge.currency : null,
    fee: balance && typeof balance.fee === 'number' ? balance.fee : null,
    feeCurrency: balance && typeof balance.currency === 'string' ? balance.currency : null,
  }
}

function readPaymentIntent(payload: unknown): StripePaymentIntent {
  const body = (payload ?? {}) as Record<string, any> // any: Stripe's body is untyped here
  if (typeof body.id !== 'string' || !body.id) throw new Error('Stripe payment intent response missing id')
  const metadata: Record<string, string> = {}
  if (body.metadata && typeof body.metadata === 'object') {
    for (const [key, value] of Object.entries(body.metadata)) if (typeof value === 'string') metadata[key] = value
  }
  const num = (value: unknown): number | null => (typeof value === 'number' ? value : null)
  return {
    id: body.id,
    status: typeof body.status === 'string' ? body.status : null,
    amount: num(body.amount),
    amount_received: num(body.amount_received),
    amount_capturable: num(body.amount_capturable),
    currency: typeof body.currency === 'string' ? body.currency : null,
    client_secret: typeof body.client_secret === 'string' ? body.client_secret : null,
    metadata,
    latest_charge: readCharge(body.latest_charge),
  }
}

async function stripePaymentIntentRequest(
  action: string,
  path: string,
  method: 'GET' | 'POST',
  params: URLSearchParams | null,
  idempotencyKey?: string,
): Promise<StripePaymentIntent> {
  const secretKey = getStripeSecretKey()
  const query = method === 'GET' && params ? `?${params.toString()}` : ''
  let response: Response
  try {
    response = await fetch(`${STRIPE_API_BASE_URL}${path}${query}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      ...(method === 'POST' ? { body: params ? params.toString() : '' } : {}),
      signal: AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    // A timeout or a network failure: nobody answered, so this says nothing about the card.
    throw new StripeApiError(action, 0, null, error instanceof Error ? error.message : String(error))
  }

  const rawText = await response.text()
  let payload: any = null // any: Stripe's body is untyped here
  try {
    payload = rawText ? JSON.parse(rawText) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const stripeError = payload?.error
    throw new StripeApiError(
      action,
      response.status,
      typeof stripeError?.code === 'string' ? stripeError.code : null,
      typeof stripeError?.message === 'string' ? stripeError.message : `API error (${response.status})`,
      typeof stripeError?.decline_code === 'string' ? stripeError.decline_code : null,
    )
  }
  return readPaymentIntent(payload)
}

/** The charge and its balance transaction come back with the intent, so the fee needs no second call. */
function expandCharge(params: URLSearchParams): URLSearchParams {
  params.append('expand[]', 'latest_charge.balance_transaction')
  return params
}

/** What a till bill payment adds after the account's card statement prefix. */
export const TILL_BILL_STATEMENT_SUFFIX = 'THE ANCHOR'

/**
 * Creates the PaymentIntent for a till bill payment: GBP, manual capture, cards and wallets with no
 * redirects. The Idempotency-Key is fixed per hold, so asking twice gives back the same intent.
 * `description` is "Order 123", never a name; no customer, email or receipt_email is ever sent.
 */
export async function createStripeTillBillPaymentIntent(input: {
  onlinePaymentId: string
  amountMinor: number
  description: string
}): Promise<StripePaymentIntent> {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new Error('A till bill payment intent needs a whole, positive number of pence')
  }
  const params = new URLSearchParams()
  params.set('amount', String(input.amountMinor))
  params.set('currency', 'gbp')
  params.set('capture_method', 'manual')
  params.set('automatic_payment_methods[enabled]', 'true')
  params.set('automatic_payment_methods[allow_redirects]', 'never')
  params.set('metadata[till_online_payment_id]', input.onlinePaymentId)
  params.set('description', input.description)
  // The account's own descriptor is "ORANGE JELLY LIMITED"; card statements then read "ORANGE JEL* THE ANCHOR"
  // (22 characters, the card limit), so a customer recognises the pub's charge and does not dispute it.
  params.set('statement_descriptor_suffix', TILL_BILL_STATEMENT_SUFFIX)
  return stripePaymentIntentRequest('payment intent creation', '/payment_intents', 'POST', params, `till-bill-${input.onlinePaymentId}`)
}

/** Reads a PaymentIntent now, with its latest charge and that charge's balance transaction (the fee). */
export async function retrieveStripePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntent> {
  return stripePaymentIntentRequest(
    'payment intent read',
    `/payment_intents/${encodeURIComponent(paymentIntentId)}`,
    'GET',
    expandCharge(new URLSearchParams()),
  )
}

/** Captures an authorised PaymentIntent in full. The key is fixed per intent, so a retry never captures twice. */
export async function captureStripePaymentIntent(paymentIntentId: string, idempotencyKey: string): Promise<StripePaymentIntent> {
  return stripePaymentIntentRequest(
    'payment intent capture',
    `/payment_intents/${encodeURIComponent(paymentIntentId)}/capture`,
    'POST',
    expandCharge(new URLSearchParams()),
    idempotencyKey,
  )
}

/** A refund as listed by Stripe, with its metadata (to tell a refund this app made from a dashboard one). */
export type StripeListedRefund = {
  id: string
  status: string | null
  amount: number | null
  metadata: Record<string, string>
}

export function readStripeListedRefund(value: unknown): StripeListedRefund | null {
  if (!value || typeof value !== 'object') return null
  const refund = value as Record<string, any> // any: Stripe's body is untyped here
  if (typeof refund.id !== 'string' || !refund.id) return null
  const metadata: Record<string, string> = {}
  if (refund.metadata && typeof refund.metadata === 'object') {
    for (const [key, entry] of Object.entries(refund.metadata)) if (typeof entry === 'string') metadata[key] = entry
  }
  return {
    id: refund.id,
    status: typeof refund.status === 'string' ? refund.status : null,
    amount: typeof refund.amount === 'number' ? refund.amount : null,
    metadata,
  }
}

/** Every refund on a PaymentIntent (up to 100, far more than a bill payment ever has). Read only. */
export async function listStripeRefundsForPaymentIntent(paymentIntentId: string): Promise<StripeListedRefund[]> {
  const secretKey = getStripeSecretKey()
  const params = new URLSearchParams({ payment_intent: paymentIntentId, limit: '100' })
  let response: Response
  try {
    response = await fetch(`${STRIPE_API_BASE_URL}/refunds?${params.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new StripeApiError('refund list', 0, null, error instanceof Error ? error.message : String(error))
  }
  const rawText = await response.text()
  let payload: any = null // any: Stripe's body is untyped here
  try {
    payload = rawText ? JSON.parse(rawText) : null
  } catch {
    payload = null
  }
  if (!response.ok) {
    const stripeError = payload?.error
    throw new StripeApiError(
      'refund list',
      response.status,
      typeof stripeError?.code === 'string' ? stripeError.code : null,
      typeof stripeError?.message === 'string' ? stripeError.message : `API error (${response.status})`,
    )
  }
  const data = Array.isArray(payload?.data) ? payload.data : []
  return data.map(readStripeListedRefund).filter((refund: StripeListedRefund | null): refund is StripeListedRefund => refund !== null)
}

/** Cancels an uncaptured PaymentIntent, which releases any authorisation on the customer's card. */
export async function cancelStripePaymentIntent(paymentIntentId: string, idempotencyKey: string): Promise<StripePaymentIntent> {
  return stripePaymentIntentRequest(
    'payment intent cancel',
    `/payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`,
    'POST',
    new URLSearchParams(),
    idempotencyKey,
  )
}

/** Reads a refund now, so a till bill refund still `pending` can be answered with what became of it. */
export async function retrieveStripeRefund(refundId: string): Promise<StripeRefund> {
  const action = 'refund read'
  const secretKey = getStripeSecretKey()
  let response: Response
  try {
    response = await fetch(`${STRIPE_API_BASE_URL}/refunds/${encodeURIComponent(refundId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new StripeApiError(action, 0, null, error instanceof Error ? error.message : String(error))
  }

  const rawText = await response.text()
  let payload: any = null // any: Stripe's body is untyped here
  try {
    payload = rawText ? JSON.parse(rawText) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const stripeError = payload?.error
    throw new StripeApiError(
      action,
      response.status,
      typeof stripeError?.code === 'string' ? stripeError.code : null,
      typeof stripeError?.message === 'string' ? stripeError.message : `API error (${response.status})`,
    )
  }
  if (typeof payload?.id !== 'string' || !payload.id) throw new Error('Stripe refund response missing id')

  return {
    id: payload.id,
    status: typeof payload.status === 'string' ? payload.status : null,
    amount: typeof payload.amount === 'number' ? payload.amount : null,
    currency: typeof payload.currency === 'string' ? payload.currency : null,
    payment_intent: typeof payload.payment_intent === 'string' ? payload.payment_intent : null,
  }
}
