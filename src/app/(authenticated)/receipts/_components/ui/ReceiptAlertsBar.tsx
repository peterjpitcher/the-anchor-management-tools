'use client'

import { useId, useState } from 'react'
import { Alert, Button, LinkButton } from '@/ds'
import type { ReceiptWorkspaceData, ReceiptWorkspaceSummary } from '@/app/actions/receipts'
import { formatDate } from '@/app/(authenticated)/receipts/utils'
import { ReceiptAiStatusNotice, countAiStatusAlerts } from './ReceiptAiStatusNotice'

interface ReceiptAlertsBarProps {
  summary: ReceiptWorkspaceSummary
  aiStatus: ReceiptWorkspaceData['aiStatus']
}

/**
 * Everything on the main page that needs a look, in one bar: "N things need checking", with Show
 * to reveal each one. The exception is "the counts could not be loaded": it means every figure on
 * the page is wrong, so it stays on screen, outside the bar and not counted in it. Renders nothing
 * when there is nothing to say.
 */
export function ReceiptAlertsBar({ summary, aiStatus }: ReceiptAlertsBarProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const panelId = useId()

  const unknown = Boolean(summary.totalsUnavailable)
  const failedJobs = summary.failedAiJobCount ?? 0
  const withoutReceipt = summary.completedWithoutReceipt ?? 0
  const count = (failedJobs > 0 ? 1 : 0) + (withoutReceipt > 0 ? 1 : 0) + countAiStatusAlerts(aiStatus)

  return (
    <>
      {unknown && (
        <Alert tone="danger" title="The transaction counts could not be loaded">
          The figures above are not known, not zero. Refresh the page to try again.
        </Alert>
      )}
      {count > 0 && (
        <div className="flex flex-col gap-3">
          <Alert
            tone="warning"
            role="status"
            title={`${count} ${count === 1 ? 'thing needs' : 'things need'} checking`}
            actions={
              <Button
                size="sm"
                variant="secondary"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpen((current) => !current)}
              >
                {open ? 'Hide' : 'Show'}
              </Button>
            }
          />
          <div id={panelId} hidden={!open} className="flex flex-col gap-3">
            {open && (
              <>
                {failedJobs > 0 && (
                  <Alert tone="warning" title={`${failedJobs} AI classification job${failedJobs !== 1 ? 's' : ''} failed`}>
                    These could not be retried automatically. Use Re-classify untagged in the More menu at the top of the page to try them again.
                  </Alert>
                )}
                {withoutReceipt > 0 && (
                  <Alert
                    tone="info"
                    role="status"
                    title={`${withoutReceipt} completed ${withoutReceipt === 1 ? 'transaction has' : 'transactions have'} no receipt and no reason`}
                  >
                    They were marked as done before a reason was asked for.{' '}
                    {summary.completedWithoutReceiptAfter
                      ? `Transactions on or before the lock date, ${formatDate(summary.completedWithoutReceiptAfter)}, are not counted. `
                      : null}
                    <LinkButton href="/receipts?noReceipt=1" variant="secondary" size="sm" className="mt-2">
                      Review Them
                    </LinkButton>
                  </Alert>
                )}
                <ReceiptAiStatusNotice status={aiStatus} />
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}
