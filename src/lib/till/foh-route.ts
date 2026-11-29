import type { SupabaseClient } from '@supabase/supabase-js'
import type { NextRequest } from 'next/server'
import { createErrorResponse, withTillFohAuth } from '@/lib/api/auth'
import { runAsMcpActor } from '@/lib/mcp/acting-context'
import { createActingClient } from '@/lib/mcp/acting-session'

/**
 * The till's way into the FOH screens' routes (owner, 29 November 2026: the till shows today's
 * bookings, vouchers, parking and events and takes bookings, with the same access the FOH iPad
 * has). `/api/till/foh/<path>` answers exactly as `/api/foh/<path>` does, because it runs the same
 * handler, signed in as the shared FOH login named by TILL_FOH_USER_ID. That account's role
 * (foh_staff) decides what the till may do, through the same permission checks, row level
 * security and audit trail as the iPad; the key's name is written on every audit entry.
 *
 * The key must hold `till:foh` by name (see withTillFohAuth). Never falls back to another account.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// FOH handlers each take their own params shape.
type RouteHandler<Context = any> = (request: NextRequest, context: Context) => Promise<Response> | Response

/** The usage log label: the till path, without ids, so api_usage groups calls by route. */
function labelFor(request: Request): string {
  const path = new URL(request.url).pathname
  return path.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '{id}')
}

/** Wraps an FOH route handler so the till can call it with its API key. */
export function tillFoh<Context>(handler: RouteHandler<Context>): RouteHandler<Context> {
  return (request, context) =>
    withTillFohAuth(request, labelFor(request), async (key) => {
      const userId = process.env.TILL_FOH_USER_ID?.trim()
      if (!userId || !UUID_PATTERN.test(userId)) {
        return createErrorResponse('Till access is not configured on this deployment', 'TILL_NOT_CONFIGURED', 503)
      }

      let client: Promise<SupabaseClient> | null = null
      const getClient = (): Promise<SupabaseClient> => {
        if (!client) {
          client = createActingClient(userId).catch((error: unknown) => {
            client = null
            throw error
          })
        }
        return client
      }

      return runAsMcpActor({ userId, keyName: key.name, channel: 'till', getClient }, async () => handler(request, context))
    })
}
