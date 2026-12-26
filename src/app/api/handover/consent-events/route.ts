import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { applyConsentEvent, listConsentEvents } from '@/lib/handover/consent'
import { isSignedByNewApp } from '@/lib/handover/signature'
import { consentCopyOn } from '@/lib/handover/switches'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const incoming = z.object({
  events: z.array(z.object({
    id: z.string().trim().min(1).max(200),
    channel: z.enum(['sms', 'whatsapp', 'email']),
    address: z.string().trim().min(3).max(320),
    scope: z.enum(['all', 'marketing']),
    kind: z.enum(['stop', 'lifted']),
    occurredAt: z.string().datetime({ offset: true }),
    reason: z.string().trim().max(200).optional(),
  })).min(1).max(200),
})

const refuse = (status: number, error: string): NextResponse => NextResponse.json({ error }, { status })

/** Stops and lifted stops recorded here since a cursor (SW-18). */
export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!consentCopyOn()) return refuse(404, 'Not found')
  if (!isSignedByNewApp(request, '')) return refuse(401, 'Invalid signature')

  const after = request.nextUrl.searchParams.get('after') ?? '0'
  if (!/^\d{1,18}$/.test(after)) return refuse(400, 'after must be a whole number')

  try {
    return NextResponse.json({ data: await listConsentEvents(Number(after)) })
  } catch (error) {
    console.error('[handover] Could not read consent events', error instanceof Error ? error.message : error)
    return refuse(503, 'Could not read the consent events. Try again.')
  }
}

/** Stops and lifted stops recorded in the new app. Safe to send twice. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!consentCopyOn()) return refuse(404, 'Not found')
  const body = Buffer.from(await request.arrayBuffer())
  if (!isSignedByNewApp(request, body)) return refuse(401, 'Invalid signature')

  let parsed: z.infer<typeof incoming>
  try {
    parsed = incoming.parse(JSON.parse(body.toString('utf8')))
  } catch {
    return refuse(400, 'Invalid consent events')
  }

  try {
    const results: Array<{ id: string; outcome: string }> = []
    // In time order, so the latest event is the last one applied.
    const ordered = [...parsed.events].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    for (const event of ordered) results.push({ id: event.id, outcome: await applyConsentEvent(event) })
    return NextResponse.json({ data: { results } })
  } catch (error) {
    console.error('[handover] Could not apply consent events', error instanceof Error ? error.message : error)
    return refuse(503, 'Could not apply the consent events. Send them again.')
  }
}
