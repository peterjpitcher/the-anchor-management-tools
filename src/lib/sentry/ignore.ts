import type { ErrorEvent } from '@sentry/nextjs'

/**
 * Events that are expected behaviour, not faults, and so are dropped before sending.
 *
 * Keep each rule as narrow as the evidence allows: an exact message and where it came from. A
 * broad rule hides real faults, so never match on a message alone when a genuine failure could
 * produce the same words.
 */

// Newer MCP clients first try the newest protocol version (2026-07-28 on 13 December 2026), get
// the SDK's 400, then connect on a version the SDK supports. Production logs show every 400 on
// /api/mcp followed by a successful initialise and tool list from the same client, so agents are
// unaffected. Sentry's MCP instrumentation still reports the SDK's rejection as an error.
const MCP_UNSUPPORTED_VERSION = /^Bad Request: Unsupported protocol version: /

function isMcpVersionProbe(event: ErrorEvent): boolean {
  const values = event.exception?.values ?? []
  return values.some(
    (value) =>
      value.mechanism?.type === 'auto.ai.mcp_server' && MCP_UNSUPPORTED_VERSION.test(value.value ?? ''),
  )
}

/** True when the event is a known, expected condition that should not be sent to Sentry. */
export function shouldIgnoreEvent(event: ErrorEvent): boolean {
  return isMcpVersionProbe(event)
}
