import { headers } from 'next/headers'
import { getMcpActingContext } from '@/lib/mcp/acting-context'

/**
 * Is this permission check deciding what a screen shows, rather than allowing a change? A moved
 * module's screens must still open, and several need a `manage` permission just to read. Anything
 * that cannot be told apart counts as a change.
 */
export async function isScreenRender(): Promise<boolean> {
  if (getMcpActingContext()) return false
  try {
    const requestHeaders = await headers()
    // A screen is drawn for a request with no body. A server action says so in `next-action`, and
    // a form posted without JavaScript has a body and a `content-type`.
    return !requestHeaders.has('next-action') && !requestHeaders.has('content-type')
  } catch {
    return false
  }
}
