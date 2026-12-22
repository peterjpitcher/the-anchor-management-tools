/**
 * The check for requests, used by the proxy: API writes and scheduled jobs of a moved module
 * (SW-12). Server actions are checked inside the action instead, because their address is only
 * the page they were called from.
 */
import { apiWriteModule, cronModule, guestPageModule, isStaffApi, type HandoverModule } from './modules'
import { readOnlyRefusal } from './readOnly'
import { isReadOnly } from './switches'

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** The module a scheduled job or queue path belongs to, when that module has moved. */
export function stoppedJobModule(path: string): HandoverModule | null {
  const moved = path === '/api/jobs/process' ? 'messaging' : cronModule(path.split('?')[0])
  return moved && isReadOnly(moved) ? moved : null
}

export type RequestRefusal = { status: number; body: Record<string, unknown> | string }

/** A string body is sent as plain text, for a guest who posted a form. */
export function handoverRequestRefusal(method: string, path: string): RequestRefusal | null {
  const job = stoppedJobModule(path)
  // A 200, so a stopped job is not raised as a failing one.
  if (job) return { status: 200, body: { success: true, skipped: 'read_only', module: job } }

  if (READ_METHODS.has(method.toUpperCase())) return null

  const guestPage = guestPageModule(path)
  if (guestPage) {
    const text = readOnlyRefusal(guestPage, 'guest')
    return text ? { status: 503, body: text } : null
  }

  const moved = apiWriteModule(path)
  const message = moved ? readOnlyRefusal(moved, isStaffApi(path) ? 'staff' : 'guest') : null
  return message ? { status: 503, body: { success: false, error: { code: 'READ_ONLY', message } } } : null
}
