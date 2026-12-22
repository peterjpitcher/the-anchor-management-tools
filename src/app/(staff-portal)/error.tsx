'use client';

import { useEffect } from 'react';
import * as Sentry from '@sentry/nextjs';
import { Button, Card, Empty } from '@/ds';
import {
  isChunkLoadFailure,
  recoverFromChunkFailure,
  retryPendingNavigation,
} from '@/components/features/shared/ChunkErrorReloader';

/**
 * A crash on a staff portal page. It renders inside the portal layout, so the header, the tab
 * row and Sign Out stay in place and the member of staff can try again or move to another tab.
 */
export default function StaffPortalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const chunkErrorMessage = `${error.name || ''}: ${error.message || ''}`;
  const isChunkError = isChunkLoadFailure(chunkErrorMessage);

  useEffect(() => {
    // A stale-deploy chunk failure is recovered by a reload below, so it is not an error to report.
    if (!isChunkError) Sentry.captureException(error);
  }, [error, isChunkError]);

  useEffect(() => {
    if (isChunkError) recoverFromChunkFailure(chunkErrorMessage);
  }, [chunkErrorMessage, isChunkError]);

  if (isChunkError) {
    return (
      <Card padding="none">
        <Empty
          title="Page update available"
          description="A new version of the staff portal is ready. Reload to carry on."
          action={
            <Button type="button" onClick={retryPendingNavigation}>
              Reload Page
            </Button>
          }
        />
      </Card>
    );
  }

  return (
    <Card padding="none">
      <Empty
        title="Something went wrong"
        description="This page could not be loaded. Please try again. If it keeps happening, tell your manager."
        action={
          <Button type="button" variant="primary" onClick={reset} className="min-h-touch">
            Try Again
          </Button>
        }
      >
        {error.digest && <p className="mt-3 text-xs text-text-muted">Error ID: {error.digest}</p>}
      </Empty>
    </Card>
  );
}
