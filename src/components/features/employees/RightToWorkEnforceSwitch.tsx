'use client'

import { useState, useTransition } from 'react'
import { Alert, Card, CardBody, CardHeader, ConfirmDialog, Switch, toast } from '@/ds'
import { setRightToWorkEnforceSwitch } from '@/app/actions/right-to-work-settings'

interface RightToWorkEnforceSwitchProps {
  /** The stored setting, or null when it could not be read. */
  enabled: boolean | null
  loadError: string | null
}

const SAVE_FAILED = 'The setting could not be saved. Try again.'

/**
 * The switch that extends the right to work block to existing staff. Off until turned on, and
 * treated as off when it cannot be read. Shown only to people who can manage employees; switching
 * on asks first, because from then on anyone without a recorded check cannot be rostered or clock in.
 */
export function RightToWorkEnforceSwitch({ enabled: initial, loadError }: RightToWorkEnforceSwitchProps): React.JSX.Element {
  const [enabled, setEnabled] = useState<boolean | null>(initial)
  const [pending, startTransition] = useTransition()
  const [confirming, setConfirming] = useState(false)

  const save = async (next: boolean): Promise<void> => {
    try {
      const result = await setRightToWorkEnforceSwitch({ enabled: next })
      if (result.error || !result.data) {
        toast.error(result.error ?? SAVE_FAILED)
        return
      }
      setEnabled(result.data.enabled)
      toast.success(result.data.enabled ? 'Right to work is enforced for everyone.' : 'Right to work is enforced for new starters only.')
    } catch {
      toast.error(SAVE_FAILED)
    }
  }

  const change = (next: boolean): void => {
    if (next) {
      setConfirming(true)
      return
    }
    startTransition(() => save(false))
  }

  return (
    <Card>
      <CardHeader
        title="Right to Work Check"
        subtitle="Who is refused a rota shift or a clock-in without a recorded check"
      />
      <CardBody className="space-y-4">
        {loadError || enabled === null ? (
          <Alert tone="danger" title="The setting could not be read">
            {loadError ?? 'Try again in a moment.'} Until it can be read, it is treated as off.
          </Alert>
        ) : (
          <>
            <Switch
              label={enabled ? 'Enforced for everyone' : 'Enforced for new starters only'}
              checked={enabled}
              disabled={pending || confirming}
              onChange={change}
            />
            <p className="text-sm text-text-muted">
              {enabled
                ? 'Anyone without a valid recorded check cannot be put on the rota or clock in.'
                : 'Anyone who finished onboarding since this started cannot be put on the rota or clock in until their check is recorded. Existing staff without one are listed on the daily email to the manager inbox.'}
            </p>
          </>
        )}
      </CardBody>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => save(true)}
        title="Enforce Right to Work for Everyone"
        message="From now on, anyone without a valid recorded right to work check cannot be given a shift, cannot have a rota week published with them on it, and cannot clock in. Check the daily list of missing checks first. Switching it off again is one click."
        confirmLabel="Switch On"
        cancelLabel="Leave Off"
        tone="danger"
      />
    </Card>
  )
}
