'use client'

import { Button, Card, CardBody } from '@/ds'
import type { NextStep, NextStepActionKind, NextStepWaitingOn } from '@/services/private-bookings/next-step'

/**
 * The "Next step" bar at the very top of a private booking: what the booking needs next, who it is
 * waiting on, and one button for the step when there is one (owner request, 5 December 2026).
 *
 * It does no work of its own. The button runs a handler the page already has (the same one the
 * existing control uses), and a handler the person may not use is simply not passed, so the
 * button is absent rather than disabled for want of a permission. Hiding it never replaces the
 * server's own check: every action still checks again.
 */

export interface NextStepControl {
  run: () => void
  loading?: boolean
  /** Why the button cannot be used right now; shown as text beside it, never as a tooltip (iPad). */
  disabledReason?: string
}

export interface NextStepBarProps {
  nextStep: NextStep | null | undefined
  /** The handler for each kind of step this person may take; a kind left out shows no button. */
  controls: Partial<Record<NextStepActionKind, NextStepControl>>
  /** The person may approve a risk review (gm_override), so a manager's step is theirs. */
  canApproveRisk: boolean
}

function waitingLabel(waitingOn: NextStepWaitingOn, canApproveRisk: boolean): string | null {
  switch (waitingOn) {
    case 'staff':
      return 'you'
    case 'manager':
      return canApproveRisk ? 'you' : 'a manager'
    case 'customer':
      return 'the customer'
    default:
      return null
  }
}

const TONE_BORDER: Record<NextStepWaitingOn, string> = {
  staff: 'border-l-4 border-l-warning',
  manager: 'border-l-4 border-l-warning',
  customer: 'border-l-4 border-l-info',
  nobody: 'border-l-4 border-l-success',
}

export function NextStepBar({ nextStep, controls, canApproveRisk }: NextStepBarProps): React.ReactElement | null {
  if (!nextStep) return null
  const label = waitingLabel(nextStep.waitingOn, canApproveRisk)
  const control = nextStep.action ? controls[nextStep.action.kind] : undefined

  return (
    <section aria-label="Next step">
      <Card className={TONE_BORDER[nextStep.waitingOn]}>
        <CardBody className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-1">
            <p className="text-ui font-medium text-text-soft">Next step</p>
            <p className="text-base font-semibold text-text-strong">{nextStep.headline}</p>
            {nextStep.detail && <p className="text-sm text-text-muted">{nextStep.detail}</p>}
            {label && (
              <p className="text-meta font-medium uppercase tracking-wider text-text-muted">Waiting on: {label}</p>
            )}
          </div>
          {nextStep.action && control && (
            <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
              <Button
                type="button"
                variant="primary"
                onClick={control.run}
                loading={control.loading}
                disabled={Boolean(control.disabledReason) || control.loading}
              >
                {nextStep.action.label}
              </Button>
              {control.disabledReason && <p className="text-xs text-text-muted">{control.disabledReason}</p>}
            </div>
          )}
        </CardBody>
      </Card>
    </section>
  )
}
