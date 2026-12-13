import { describe, expect, it } from 'vitest'
import type { ErrorEvent } from '@sentry/nextjs'
import { shouldIgnoreEvent } from '@/lib/sentry/ignore'
import { sentryOptions } from '@/lib/sentry/options'

function exceptionEvent(value: string, mechanism: string): ErrorEvent {
  return {
    type: undefined,
    exception: { values: [{ type: 'Error', value, mechanism: { type: mechanism, handled: false } }] },
  } as ErrorEvent
}

const PROBE =
  'Bad Request: Unsupported protocol version: 2026-07-28 (supported versions: 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07)'

describe('shouldIgnoreEvent', () => {
  it('drops the MCP SDK rejecting a newer protocol version the client then falls back from', () => {
    expect(shouldIgnoreEvent(exceptionEvent(PROBE, 'auto.ai.mcp_server'))).toBe(true)
  })

  it('keeps the same words from anywhere other than the MCP server instrumentation', () => {
    expect(shouldIgnoreEvent(exceptionEvent(PROBE, 'generic'))).toBe(false)
  })

  it('keeps other MCP server errors', () => {
    expect(shouldIgnoreEvent(exceptionEvent('Bad Request: Server not initialized', 'auto.ai.mcp_server'))).toBe(false)
  })

  it('keeps the server action failure, which a genuinely failed save also produces', () => {
    const event = exceptionEvent(
      'An unexpected response was received from the server.',
      'auto.browser.global_handlers.onunhandledrejection',
    )
    expect(shouldIgnoreEvent(event)).toBe(false)
  })

  it('is wired into beforeSend', () => {
    expect(sentryOptions.beforeSend(exceptionEvent(PROBE, 'auto.ai.mcp_server'))).toBeNull()
    expect(sentryOptions.beforeSend(exceptionEvent('Something broke', 'generic'))).not.toBeNull()
  })
})
