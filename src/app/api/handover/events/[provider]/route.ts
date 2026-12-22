import { NextRequest, NextResponse } from 'next/server'
import { POST as paypalWebhook } from '@/app/api/webhooks/paypal/route'
import { POST as resendWebhook } from '@/app/api/webhooks/resend/route'
import { POST as twilioWebhook } from '@/app/api/webhooks/twilio/route'
import { POST as stripeWebhook } from '@/app/api/stripe/webhook/route'
import { runAsPassedOnEvent } from '@/lib/handover/forwardedEvent'
import { isSignedByNewApp, SIGNATURE_HEADER, TIMESTAMP_HEADER } from '@/lib/handover/signature'
import { forwardedEventsOn } from '@/lib/handover/switches'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const HANDLERS: Record<string, { path: string; handle: (request: NextRequest) => Promise<Response> }> = {
  paypal: { path: '/api/webhooks/paypal', handle: paypalWebhook },
  resend: { path: '/api/webhooks/resend', handle: resendWebhook },
  stripe: { path: '/api/stripe/webhook', handle: stripeWebhook },
  twilio: { path: '/api/webhooks/twilio', handle: twilioWebhook },
}

/**
 * A provider event the new app received and does not own, passed on untouched: the original body
 * and headers, plus the hand-over signature. The provider's own handler does the work, so its
 * duplicate check covers a second delivery.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ provider: string }> },
): Promise<Response> {
  const { provider } = await context.params
  const target = Object.hasOwn(HANDLERS, provider) ? HANDLERS[provider] : undefined
  if (!forwardedEventsOn() || !target) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const body = Buffer.from(await request.arrayBuffer())
  if (!isSignedByNewApp(request, body)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  const headers = new Headers(request.headers)
  for (const name of [SIGNATURE_HEADER, TIMESTAMP_HEADER, 'content-length']) headers.delete(name)

  const url = new URL(`${target.path}${new URL(request.url).search}`, request.url)
  const original = new NextRequest(url, { method: 'POST', headers, body: new Uint8Array(body) })
  return runAsPassedOnEvent(() => target.handle(original))
}
