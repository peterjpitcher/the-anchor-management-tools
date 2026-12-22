import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  StripeApiError,
  cancelStripePaymentIntent,
  captureStripePaymentIntent,
  createStripeTillBillPaymentIntent,
  getStripePublishableKey,
  retrieveStripePaymentIntent,
  retrieveStripeRefund,
} from '@/lib/payments/stripe'

/**
 * The Stripe calls behind till bill payments (A18), against a stubbed fetch: nothing reaches Stripe and
 * every key and id is made up. Shows the request is form-encoded with the right Idempotency-Key and no
 * name or contact detail, and that a 4xx, a 5xx and a timeout are told apart.
 */

const HOLD = '11111111-1111-4111-8111-111111111111'

const intentBody = {
  id: 'pi_1',
  status: 'requires_payment_method',
  amount: 1250,
  currency: 'gbp',
  client_secret: 'pi_1_secret_made_up',
  metadata: { till_online_payment_id: HOLD },
  latest_charge: null,
}

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

describe('Stripe till bill payment calls', () => {
  const fetchMock = vi.fn()
  const original = { secret: process.env.STRIPE_SECRET_KEY, publishable: process.env.STRIPE_PUBLISHABLE_KEY }

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    process.env.STRIPE_SECRET_KEY = 'sk_test_made_up'
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_made_up'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (original.secret === undefined) delete process.env.STRIPE_SECRET_KEY
    else process.env.STRIPE_SECRET_KEY = original.secret
    if (original.publishable === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY
    else process.env.STRIPE_PUBLISHABLE_KEY = original.publishable
  })

  it('creates a manual-capture GBP intent with no redirects, the hold in metadata, and the hold-fixed Idempotency-Key', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, intentBody))
    const intent = await createStripeTillBillPaymentIntent({ onlinePaymentId: HOLD, amountMinor: 1250, description: 'Order 7' })
    expect(intent).toMatchObject({ id: 'pi_1', status: 'requires_payment_method', amount: 1250, currency: 'gbp', client_secret: 'pi_1_secret_made_up' })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.stripe.com/v1/payment_intents')
    expect(init.method).toBe('POST')
    expect(init.headers['Idempotency-Key']).toBe(`till-bill-${HOLD}`)
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams(init.body)
    expect(Object.fromEntries(form)).toEqual({
      amount: '1250',
      currency: 'gbp',
      capture_method: 'manual',
      'automatic_payment_methods[enabled]': 'true',
      'automatic_payment_methods[allow_redirects]': 'never',
      'metadata[till_online_payment_id]': HOLD,
      description: 'Order 7',
      statement_descriptor_suffix: 'THE ANCHOR',
    })
    // No customer, no email, no receipt_email: nothing about a person.
    expect(init.body).not.toMatch(/customer|email|receipt|name|phone/)
  })

  it('refuses an amount that is not whole positive pence, without calling Stripe', async () => {
    for (const amountMinor of [0, -1, 12.5, Number.NaN]) {
      await expect(createStripeTillBillPaymentIntent({ onlinePaymentId: HOLD, amountMinor, description: 'x' })).rejects.toThrow()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads an intent with its charge and fee expanded, and reads the fee from the balance transaction', async () => {
    fetchMock.mockResolvedValueOnce(
      reply(200, {
        ...intentBody,
        status: 'succeeded',
        amount_received: 1250,
        latest_charge: { id: 'ch_1', amount: 1250, currency: 'gbp', balance_transaction: { fee: 43, currency: 'gbp' } },
      }),
    )
    const intent = await retrieveStripePaymentIntent('pi_1')
    expect(intent.latest_charge).toEqual({ id: 'ch_1', amount: 1250, currency: 'gbp', fee: 43, feeCurrency: 'gbp' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.stripe.com/v1/payment_intents/pi_1?expand%5B%5D=latest_charge.balance_transaction')
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
  })

  it('reads a charge whose balance transaction is not ready (an id string) as having no fee', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { ...intentBody, latest_charge: { id: 'ch_1', amount: 1250, currency: 'gbp', balance_transaction: 'txn_1' } }))
    expect((await retrieveStripePaymentIntent('pi_1')).latest_charge).toMatchObject({ id: 'ch_1', fee: null, feeCurrency: null })
  })

  it('captures and cancels with their own Idempotency-Keys', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { ...intentBody, status: 'succeeded' }))
    await captureStripePaymentIntent('pi_1', 'cap-key')
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.stripe.com/v1/payment_intents/pi_1/capture')
    expect(fetchMock.mock.calls[0][1].headers['Idempotency-Key']).toBe('cap-key')
    fetchMock.mockResolvedValueOnce(reply(200, { ...intentBody, status: 'canceled' }))
    await cancelStripePaymentIntent('pi_1', 'cancel-key')
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.stripe.com/v1/payment_intents/pi_1/cancel')
    expect(fetchMock.mock.calls[1][1].headers['Idempotency-Key']).toBe('cancel-key')
  })

  it('tells a 4xx (Stripe refused the request) from a 5xx, a 429 and a timeout (never a verdict on the card)', async () => {
    const attempt = async () => {
      try {
        await retrieveStripePaymentIntent('pi_1')
      } catch (error) {
        return error as StripeApiError
      }
      throw new Error('expected a failure')
    }

    fetchMock.mockResolvedValueOnce(reply(402, { error: { code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card was declined.' } }))
    const declined = await attempt()
    expect(declined).toBeInstanceOf(StripeApiError)
    expect(declined).toMatchObject({ status: 402, code: 'card_declined', declineCode: 'insufficient_funds', isOutage: false })

    fetchMock.mockResolvedValueOnce(reply(400, { error: { code: 'payment_intent_unexpected_state', message: 'x' } }))
    expect(await attempt()).toMatchObject({ status: 400, code: 'payment_intent_unexpected_state', isOutage: false })

    fetchMock.mockResolvedValueOnce(reply(500, { error: { message: 'oops' } }))
    expect(await attempt()).toMatchObject({ status: 500, isOutage: true })

    fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }))
    expect(await attempt()).toMatchObject({ status: 502, isOutage: true })

    fetchMock.mockResolvedValueOnce(reply(429, { error: { code: 'rate_limit', message: 'slow down' } }))
    expect(await attempt()).toMatchObject({ status: 429, isOutage: true })

    fetchMock.mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'))
    expect(await attempt()).toMatchObject({ status: 0, isOutage: true })
  })

  it('reads a refund with a GET and a timeout, and throws StripeApiError when Stripe refuses or does not answer', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { id: 're_1', status: 'succeeded', amount: 500, currency: 'gbp', payment_intent: 'pi_1' }))
    expect(await retrieveStripeRefund('re_1')).toEqual({ id: 're_1', status: 'succeeded', amount: 500, currency: 'gbp', payment_intent: 'pi_1' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.stripe.com/v1/refunds/re_1')
    expect(init.method).toBe('GET')
    expect(init.signal).toBeInstanceOf(AbortSignal)

    fetchMock.mockResolvedValueOnce(reply(404, { error: { code: 'resource_missing', message: 'No such refund' } }))
    await expect(retrieveStripeRefund('re_x')).rejects.toMatchObject({ status: 404, code: 'resource_missing', isOutage: false })
    fetchMock.mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'))
    await expect(retrieveStripeRefund('re_1')).rejects.toMatchObject({ status: 0, isOutage: true })
  })

  it('sends a request timeout signal, and never puts the secret key in an error', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'))
    await expect(retrieveStripePaymentIntent('pi_1')).rejects.toThrow(/network down/)
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
    fetchMock.mockResolvedValueOnce(reply(401, { error: { message: 'Invalid API Key provided' } }))
    const failure = await retrieveStripePaymentIntent('pi_1').catch((error: Error) => error)
    expect((failure as Error).message).not.toContain('sk_test_made_up')
  })

  it('answers the publishable key only when it is one (pk_), never a secret key', () => {
    expect(getStripePublishableKey()).toBe('pk_test_made_up')
    process.env.STRIPE_PUBLISHABLE_KEY = 'sk_test_made_up'
    expect(() => getStripePublishableKey()).toThrow(/not a publishable key/)
    process.env.STRIPE_PUBLISHABLE_KEY = '  '
    expect(() => getStripePublishableKey()).toThrow(/not configured/)
    delete process.env.STRIPE_PUBLISHABLE_KEY
    expect(() => getStripePublishableKey()).toThrow(/not configured/)
  })

  it('fails when the secret key is not set, without calling Stripe', async () => {
    delete process.env.STRIPE_SECRET_KEY
    await expect(retrieveStripePaymentIntent('pi_1')).rejects.toThrow(/STRIPE_SECRET_KEY/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
