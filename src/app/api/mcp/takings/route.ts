import { createErrorResponse, withTakingsAuth } from '@/lib/api/auth'
import { buildTakingsServer } from '@/lib/mcp/takings'
import { mcpMethodNotAllowed, serveMcpRequest } from '@/lib/mcp/transport'
import { usageLabel } from '@/lib/mcp/usage-label'

/**
 * An MCP server with one tool, get_takings, for the takings widget on Peter's iPhone. Its key
 * (`read:takings`) reads sales totals and nothing else: this route never acts as anyone's account,
 * unlike /api/mcp beside it. How to connect it: docs/agent-mcp.md.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function POST(request: Request): Promise<Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return createErrorResponse('The request body must be JSON-RPC', 'PARSE_ERROR', 400)
  }
  return withTakingsAuth(request, usageLabel(body, '/api/mcp/takings'), () =>
    serveMcpRequest(buildTakingsServer(), request, body),
  )
}

export function GET(): Response {
  return mcpMethodNotAllowed()
}

export function DELETE(): Response {
  return mcpMethodNotAllowed()
}
