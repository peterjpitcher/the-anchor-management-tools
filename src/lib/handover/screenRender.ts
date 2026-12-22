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
    return !requestHeaders.has('next-action') && requestHeaders.get('accept')?.includes('application/json') !== true
  } catch {
    return false
  }
}
