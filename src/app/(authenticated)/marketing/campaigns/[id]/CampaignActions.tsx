'use client'

import { useRouter } from 'next/navigation'
import { useState, useTransition } from 'react'

import { Button, ConfirmDialog, Input, Modal, toast } from '@/ds'
import {
  activateMarketingLifecycleCampaign,
  cancelMarketingCampaign,
  pauseMarketingCampaign,
  resumeMarketingCampaign,
  scheduleMarketingCampaign,
  sendMarketingTestEmail,
} from '@/app/actions/marketing-campaigns'
import { londonLocalInputToUtcIso, utcIsoToLondonLocalInput } from '@/lib/dateUtils'
import type { LifecycleCampaignStats } from '@/services/marketing-lifecycle'
import type { MarketingCampaign } from '@/types/marketing'

import { LifecyclePanel } from './LifecyclePanel'

/**
 * The interactive islands of a campaign page. Everything else on the page (the summary, the
 * figures, the link and recipient tables, the preview) is rendered on the server, so the
 * browser only hydrates the header actions and their dialogs and the control group form (the
 * recipients pager is the shared `UrlTablePagination`).
 */

/** The fields the header actions need, so the whole campaign row is not sent to the browser. */
export type CampaignActionTarget = Pick<MarketingCampaign, 'id' | 'status' | 'kind' | 'scheduledFor'>

export function CampaignHeaderActions({ campaign }: { campaign: CampaignActionTarget }) {
  const router = useRouter()
  const [, startTransition] = useTransition()
  const [busy, setBusy] = useState(false)

  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [testSendOpen, setTestSendOpen] = useState(false)
  const [switchOnOpen, setSwitchOnOpen] = useState(false)
  const [scheduledLocal, setScheduledLocal] = useState(
    campaign.scheduledFor ? utcIsoToLondonLocalInput(campaign.scheduledFor) : '',
  )
  const [scheduleError, setScheduleError] = useState<string | null>(null)

  const { status } = campaign
  // A return-visit campaign is switched on rather than scheduled: it has no single send time.
  const isLifecycle = campaign.kind === 'lifecycle'
  const canSchedule = status === 'draft' && !isLifecycle
  const canSwitchOn = status === 'draft' && isLifecycle
  const canPause = status === 'sending' || status === 'scheduled'
  const canResume = status === 'paused'
  const canCancel = status === 'draft' || status === 'scheduled' || status === 'sending' || status === 'paused'

  /** Returns whether the action succeeded, so a caller can keep a dialog open on failure. */
  async function runAction(
    label: string,
    action: () => Promise<{ success?: boolean; error?: string }>,
  ): Promise<boolean> {
    setBusy(true)
    let result: { success?: boolean; error?: string }
    try {
      result = await action()
    } catch {
      result = { error: 'Could not reach the server. Check your connection and try again.' }
    }
    setBusy(false)

    if (result.error) {
      toast.error(result.error)
      return false
    }
    toast.success(label)
    startTransition(() => {
      router.refresh()
    })
    return true
  }

  async function handleSchedule() {
    if (!scheduledLocal) {
      setScheduleError('Pick a date and time first.')
      return
    }
    const scheduledFor = londonLocalInputToUtcIso(scheduledLocal)
    if (!scheduledFor) {
      setScheduleError('That send time is not a valid date.')
      return
    }

    // The dialog stays open until the schedule has gone through, so a refusal (a time in the
    // past, an empty audience) can be fixed and retried without starting again.
    const scheduled = await runAction('Campaign scheduled.', () =>
      scheduleMarketingCampaign(campaign.id, { scheduledFor }),
    )
    if (scheduled) setScheduleOpen(false)
  }

  return (
    <>
      {/* Only the actions this campaign can take right now, so the header never holds more
          than three: Test Send, then Cancel Campaign (destructive, before the primary), then
          the next step (Schedule Campaign for a draft, Resume for a paused campaign). Pause is
          secondary. */}
      <Button variant="secondary" size="sm" onClick={() => setTestSendOpen(true)} disabled={busy}>
        Test Send
      </Button>
      {canPause && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => runAction('Campaign paused.', () => pauseMarketingCampaign(campaign.id))}
          disabled={busy}
        >
          Pause
        </Button>
      )}
      {canCancel && (
        <Button variant="danger" size="sm" onClick={() => setCancelOpen(true)} disabled={busy}>
          Cancel Campaign
        </Button>
      )}
      {canSchedule && (
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            setScheduleError(null)
            setScheduleOpen(true)
          }}
          disabled={busy}
        >
          Schedule Campaign
        </Button>
      )}
      {canSwitchOn && (
        <Button variant="primary" size="sm" onClick={() => setSwitchOnOpen(true)} disabled={busy}>
          Switch On
        </Button>
      )}
      {canResume && (
        <Button
          variant="primary"
          size="sm"
          onClick={() => runAction('Campaign resumed.', () => resumeMarketingCampaign(campaign.id))}
          disabled={busy}
        >
          Resume
        </Button>
      )}

      <Modal
        open={scheduleOpen}
        onClose={() => setScheduleOpen(false)}
        title="Schedule Campaign"
        width="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setScheduleOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" onClick={handleSchedule} loading={busy}>
              Schedule Campaign
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-text">
            Scheduling freezes the content and the audience. The number of recipients is fixed at
            this moment and cannot be changed afterwards without cancelling.
          </p>
          <Input
            type="datetime-local"
            label="Send at (London time)"
            value={scheduledLocal}
            error={scheduleError ?? undefined}
            onChange={(event) => {
              setScheduledLocal(event.target.value)
              setScheduleError(null)
            }}
            fullWidth
          />
          <p className="text-sm text-text-muted">
            It still waits for the send window and for sending to be switched on.
          </p>
        </div>
      </Modal>

      <ConfirmDialog
        open={switchOnOpen}
        onClose={() => setSwitchOnOpen(false)}
        onConfirm={async () => {
          const switched = await runAction('Campaign switched on.', () =>
            activateMarketingLifecycleCampaign(campaign.id),
          )
          if (switched) setSwitchOnOpen(false)
        }}
        closeOnConfirm={false}
        title="Switch On"
        message={
          <div className="space-y-3">
            <p>
              This freezes the email as it is now and starts sending it on its send days to every
              guest the rule picks, each with their own voucher. Pause it at any time; content
              changes need a new campaign.
            </p>
            <p className="text-text-muted">Send yourself a test first and read it on your phone.</p>
          </div>
        }
        confirmLabel="Switch On"
        tone="primary"
      />

      <ConfirmDialog
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        onConfirm={async () => {
          const cancelled = await runAction('Campaign cancelled.', () => cancelMarketingCampaign(campaign.id))
          if (cancelled) setCancelOpen(false)
        }}
        closeOnConfirm={false}
        title="Cancel Campaign"
        message="Anything not yet sent will be stopped. Emails already sent cannot be pulled back, and a cancelled campaign cannot be restarted."
        confirmLabel="Cancel Campaign"
        cancelLabel="Keep Campaign"
        tone="danger"
      />

      {/* No fields, so a ConfirmDialog. It stays open when the send fails, so it can be retried. */}
      <ConfirmDialog
        open={testSendOpen}
        onClose={() => setTestSendOpen(false)}
        onConfirm={async () => {
          const sent = await runAction('Test email sent to you.', () => sendMarketingTestEmail(campaign.id))
          if (sent) setTestSendOpen(false)
        }}
        closeOnConfirm={false}
        title="Test Send"
        message={
          <div className="space-y-3">
            <p>
              This sends the campaign to your own email address so you can see it as a recipient
              will. Nothing is recorded against any contact, so it does not affect the audience,
              the frequency cap or the campaign figures.
            </p>
            <p className="text-text-muted">
              Worth checking in Outlook on Windows, Gmail, and Apple Mail in dark mode. Those are
              the three that render email differently enough to matter.
            </p>
          </div>
        }
        confirmLabel="Send It to Me"
        tone="primary"
      />
    </>
  )
}

/** The return-visit panel, refreshing the server-rendered page after a control group save. */
export function CampaignLifecyclePanel(props: {
  campaign: MarketingCampaign
  stats: LifecycleCampaignStats | null
  statsError: string | null
  canSend: boolean
}) {
  const router = useRouter()
  return <LifecyclePanel {...props} onChanged={() => router.refresh()} />
}
