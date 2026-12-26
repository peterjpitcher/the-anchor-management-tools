/** Calls from this app to the new one. Every failure is thrown with a reason a person can read. */
import { newAppUrl } from './switches'

const TIMEOUT_MS = 8_000

export class NewAppError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NewAppError'
  }
}

export async function callNewApp(path: string, init: RequestInit = {}): Promise<unknown> {
  const base = newAppUrl()
  const key = process.env.HANDOVER_NEW_APP_KEY?.trim()
  if (!base || !key) throw new NewAppError('The connection to the new app is not set up.')

  let response: Response
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${key}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new NewAppError('The new app could not be reached.')
  }

  const body = await response.json().catch(() => null) as { data?: unknown; error?: { message?: string } } | null
  if (!response.ok || !body || body.data === undefined) {
    throw new NewAppError(body?.error?.message ?? `The new app refused the request (${response.status}).`)
  }
  return body.data
}
