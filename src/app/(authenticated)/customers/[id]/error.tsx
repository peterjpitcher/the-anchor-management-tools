'use client'

import { useEffect, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import * as Sentry from '@sentry/nextjs'
import { PageLayout } from '@/ds'
import { CUSTOMERS_BACK_LABEL } from '../_shared/nav'

/**
 * A fault loading a customer (the database or a permission lookup failed). Shown as a fault with
 * a retry, never as "this customer could not be found", which is the 404's job.
 */
export default function CustomerError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}): React.JSX.Element {
  const router = useRouter()
  const [, startTransition] = useTransition()

  useEffect(() => {
    Sentry.captureException(error)
  }, [error])

  return (
    <PageLayout
      title="Customer"
      backButton={{ label: CUSTOMERS_BACK_LABEL, href: '/customers' }}
      error={`This customer could not be loaded. Please try again.${error.digest ? ` (Error ID: ${error.digest})` : ''}`}
      onRetry={() => {
        // reset alone re-renders the old server result; refresh fetches the page again.
        startTransition(() => {
          router.refresh()
          reset()
        })
      }}
    />
  )
}
