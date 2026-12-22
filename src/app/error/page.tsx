import ErrorClient from './_components/ErrorClient'

const FRIENDLY_MESSAGES: Record<string, { title: string; message: string }> = {
  missing_state: {
    title: 'Password Reset Timed Out',
    message:
      'The confirmation window took too long and the secure link expired. Please request a fresh reset email and click it on the same device.',
  },
  missing_token: {
    title: 'Reset Link Incomplete',
    message:
      'We could not read the reset link. Request a new password email and try again. Reach out if the problem persists.',
  },
  otp_expired: {
    title: 'Link Already Used or Expired',
    message:
      'This link was already used or has expired. If you were resetting your password, request a new reset email below.',
  },
  verify_failed: {
    title: 'Link Could Not Be Confirmed',
    message:
      'We could not confirm that link. If you were resetting your password, request a new reset email and try again.',
  },
  over_email_send_rate_limit: {
    title: 'Too Many Reset Attempts',
    message:
      'Please wait a few seconds before requesting another password reset email.',
  },
  rate_limited: {
    title: 'Too Many Attempts',
    message:
      'Please wait a few minutes before opening that link again.',
  },
}

/** Codes for a dead or broken emailed link, where a fresh reset email is the way forward. */
const RESET_LINK_CODES = new Set(['missing_state', 'missing_token', 'otp_expired', 'verify_failed'])

function normaliseCode(code?: string | string[]) {
  const first = Array.isArray(code) ? code[0] : code
  return first ? first.toLowerCase() : undefined
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>

type PageProps = {
  searchParams: SearchParams
}

export default async function ErrorPage({ searchParams }: PageProps) {
  const params = await searchParams
  const code = normaliseCode(params.code)
  // Only a code this page recognises is echoed back as a reference: the query string is written
  // by whoever made the link, so anything else is not shown.
  const friendly = code && Object.hasOwn(FRIENDLY_MESSAGES, code) ? FRIENDLY_MESSAGES[code] : null

  return (
    <ErrorClient
      title={friendly?.title ?? 'Something Went Wrong'}
      message={
        friendly?.message ??
        'We were not able to complete that request. Try again in a moment, or contact support if the issue continues.'
      }
      code={friendly ? code : undefined}
      showResetLink={Boolean(code && RESET_LINK_CODES.has(code))}
    />
  )
}
