/**
 * The error every signing function throws on purpose. It lives here, apart from service.ts, so
 * the uploaded-document modules can throw and catch it without importing the service (which
 * imports them) and creating a cycle. service.ts re-exports it, so existing imports still work.
 */
export class SigningError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = 'SigningError'
  }
}
