'use client'

import { useState } from 'react'

import {
  Alert,
  Button,
  Card,
  CardBody,
  CardHeader,
  ConfirmDialog,
  Field,
  Fieldset,
  FormFooter,
  Input,
  PageLayout,
  Select,
  Switch,
  toast,
} from '@/ds'
import { updateMarketingSettings } from '@/app/actions/marketing-campaigns'
import type { MarketingSettings } from '@/types/marketing'

import {
  HOUR_OPTIONS,
  ISO_DAY_OPTIONS,
  ProviderReadyBadge,
  SendSwitchBadge,
  formatDateTimeInLondon,
  formatHour,
  formatSendDays,
} from '../_shared/marketing-ui'
import { marketingLayout } from '../_shared/nav'

export type MarketingReadiness =
  | { ok: true; from: string; replyTo: string | null }
  | { ok: false; missing: string[] }

interface MarketingSettingsClientProps {
  settings: MarketingSettings
  readiness: MarketingReadiness
}

export function MarketingSettingsClient({
  settings: initialSettings,
  readiness,
}: MarketingSettingsClientProps) {
  const [settings, setSettings] = useState(initialSettings)
  const [savingSwitch, setSavingSwitch] = useState(false)
  const [savingWindow, setSavingWindow] = useState(false)
  const [confirmEnable, setConfirmEnable] = useState(false)
  const [windowErrors, setWindowErrors] = useState<{
    sendDays?: string
    endHour?: string
    frequencyCapDays?: string
    batchSize?: string
  }>({})
  const [windowSaveError, setWindowSaveError] = useState<string | null>(null)

  // Sending cannot be switched on while marketing email is not configured: nothing could go
  // out, and a switch reading "on" would say otherwise. Switching off always stays possible.
  const cannotEnable = !readiness.ok && !settings.sendsEnabled

  const [form, setForm] = useState({
    startHour: String(initialSettings.sendWindowStartHour),
    endHour: String(initialSettings.sendWindowEndHour),
    sendDays: initialSettings.sendDays,
    frequencyCapDays: String(initialSettings.frequencyCapDays),
    batchSize: String(initialSettings.batchSize),
  })

  async function applySendsEnabled(nextValue: boolean) {
    setSavingSwitch(true)
    const result = await updateMarketingSettings({ sendsEnabled: nextValue })
    setSavingSwitch(false)

    if (result.error || !result.data) {
      toast.error(result.error ?? 'Could not change the send switch')
      return
    }

    setSettings(result.data)
    toast.success(
      nextValue
        ? 'Sending is on. Scheduled campaigns will go out inside the send window.'
        : 'Sending is off. Nothing will go out until you turn it back on.',
    )
  }

  function handleSwitchChange(nextValue: boolean) {
    // Turning sending on is the consequential direction, so it asks first. Turning it off is
    // the safe direction and happens immediately, which is what a kill switch has to do.
    if (nextValue) {
      setConfirmEnable(true)
      return
    }
    void applySendsEnabled(false)
  }

  function toggleDay(day: number) {
    setWindowErrors((prev) => ({ ...prev, sendDays: undefined }))
    setForm((prev) => ({
      ...prev,
      sendDays: prev.sendDays.includes(day)
        ? prev.sendDays.filter((value) => value !== day)
        : [...prev.sendDays, day].sort((a, b) => a - b),
    }))
  }

  async function handleSaveWindow() {
    const startHour = Number.parseInt(form.startHour, 10)
    const endHour = Number.parseInt(form.endHour, 10)
    const frequencyCapDays = Number.parseInt(form.frequencyCapDays, 10)
    const batchSize = Number.parseInt(form.batchSize, 10)

    const nextErrors = {
      sendDays: form.sendDays.length ? undefined : 'Pick at least one day for sending.',
      endHour:
        Number.isFinite(startHour) && Number.isFinite(endHour) && endHour > startHour
          ? undefined
          : 'The send window must end after it starts.',
      frequencyCapDays:
        Number.isFinite(frequencyCapDays) && frequencyCapDays >= 0 && frequencyCapDays <= 365
          ? undefined
          : 'Enter a whole number of days from 0 to 365.',
      batchSize:
        Number.isFinite(batchSize) && batchSize >= 1 && batchSize <= 200
          ? undefined
          : 'Enter a number from 1 to 200.',
    }
    setWindowErrors(nextErrors)
    setWindowSaveError(null)
    if (Object.values(nextErrors).some(Boolean)) return

    setSavingWindow(true)
    const result = await updateMarketingSettings({
      sendWindowStartHour: startHour,
      sendWindowEndHour: endHour,
      sendDays: form.sendDays,
      frequencyCapDays,
      batchSize,
    })
    setSavingWindow(false)

    if (result.error || !result.data) {
      setWindowSaveError(result.error ?? 'Could not save the send window')
      return
    }

    setSettings(result.data)
    toast.success('Send window saved.')
  }

  return (
    <PageLayout {...marketingLayout('settings', { canManageSettings: true })} containerSize="md">
        <Card>
          <CardHeader title="Campaign Sending" action={<SendSwitchBadge enabled={settings.sendsEnabled} />} />
          <CardBody>
            <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
              <div className="min-w-0 space-y-2">
                <p className="text-sm text-text">
                  Turning this off stops all campaign sending immediately, including a campaign
                  that is part way through. Transactional email such as booking confirmations is
                  not affected.
                </p>
                <p className="text-xs text-text-muted">
                  Last changed {formatDateTimeInLondon(settings.updatedAt)}.
                </p>
              </div>
              <div className="shrink-0">
                <Switch
                  label={settings.sendsEnabled ? 'Sending is on' : 'Sending is off'}
                  checked={settings.sendsEnabled}
                  onChange={handleSwitchChange}
                  disabled={savingSwitch || cannotEnable}
                />
              </div>
            </div>
            {cannotEnable && (
              <p className="mt-3 text-sm text-text-muted">
                Sending cannot be switched on until marketing email is configured. The missing
                settings are listed under Configuration below.
              </p>
            )}
          </CardBody>
        </Card>

        {!settings.sendsEnabled && (
          <Alert tone="warning" title="Nothing is going out right now">
            Campaigns can still be written and scheduled. They will sit and wait until sending is
            switched on.
          </Alert>
        )}

        <Card>
          <CardHeader
            title="When Campaigns Can Go Out"
            subtitle="Emails are only sent on these days, inside these hours, London time"
          />
          <CardBody>
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Send window starts">
                  <Select
                    options={HOUR_OPTIONS}
                    value={form.startHour}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, startHour: event.target.value }))
                      setWindowErrors((prev) => ({ ...prev, endHour: undefined }))
                    }}
                    fullWidth
                  />
                </Field>
                <Field label="Send window ends" error={windowErrors.endHour}>
                  <Select
                    options={HOUR_OPTIONS}
                    value={form.endHour}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, endHour: event.target.value }))
                      setWindowErrors((prev) => ({ ...prev, endHour: undefined }))
                    }}
                    fullWidth
                  />
                </Field>
              </div>

              <Fieldset
                legend="Days"
                hint="A scheduled campaign waits for the next allowed day if it falls outside these."
                error={windowErrors.sendDays}
              >
                <div className="flex flex-wrap gap-2">
                  {ISO_DAY_OPTIONS.map((day) => {
                    const selected = form.sendDays.includes(day.value)
                    return (
                      <Button
                        key={day.value}
                        type="button"
                        variant={selected ? 'primary' : 'secondary'}
                        size="sm"
                        onClick={() => toggleDay(day.value)}
                        aria-pressed={selected}
                      >
                        {day.short}
                      </Button>
                    )
                  })}
                </div>
              </Fieldset>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Input
                  label="Do not email the same contact within"
                  hint="Days. Zero means no limit."
                  type="number"
                  min={0}
                  max={365}
                  value={form.frequencyCapDays}
                  error={windowErrors.frequencyCapDays}
                  onChange={(event) => {
                    setForm((prev) => ({ ...prev, frequencyCapDays: event.target.value }))
                    setWindowErrors((prev) => ({ ...prev, frequencyCapDays: undefined }))
                  }}
                  fullWidth
                />
                <Input
                  label="Emails per batch"
                  hint="How many go out each time the sender runs."
                  type="number"
                  min={1}
                  max={200}
                  value={form.batchSize}
                  error={windowErrors.batchSize}
                  onChange={(event) => {
                    setForm((prev) => ({ ...prev, batchSize: event.target.value }))
                    setWindowErrors((prev) => ({ ...prev, batchSize: undefined }))
                  }}
                  fullWidth
                />
              </div>

              {windowSaveError && (
                <Alert tone="danger" size="sm" title="Send window not saved">
                  <span className="break-words">{windowSaveError}</span>
                </Alert>
              )}

              <FormFooter
                start={
                  <>
                    Currently {formatHour(settings.sendWindowStartHour)} to{' '}
                    {formatHour(settings.sendWindowEndHour)} on {formatSendDays(settings.sendDays)}.
                  </>
                }
              >
                <Button variant="primary" onClick={handleSaveWindow} loading={savingWindow}>
                  Save Send Window
                </Button>
              </FormFooter>
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Configuration"
            subtitle="Read-only: these come from the environment and need a deploy to change"
          />
          <CardBody>
            {readiness.ok ? (
              <dl className="space-y-3 text-sm">
                <div className="flex flex-col gap-1 sm:flex-row sm:gap-3">
                  <dt className="w-40 shrink-0 text-text-muted">Provider</dt>
                  <dd className="min-w-0 break-words text-text">
                    Resend <ProviderReadyBadge />
                  </dd>
                </div>
                <div className="flex flex-col gap-1 sm:flex-row sm:gap-3">
                  <dt className="w-40 shrink-0 text-text-muted">From address</dt>
                  <dd className="min-w-0 break-all text-text">{readiness.from}</dd>
                </div>
                <div className="flex flex-col gap-1 sm:flex-row sm:gap-3">
                  <dt className="w-40 shrink-0 text-text-muted">Replies go to</dt>
                  <dd className="min-w-0 break-all text-text">
                    {readiness.replyTo ?? 'The from address'}
                  </dd>
                </div>
                <div className="flex flex-col gap-1 sm:flex-row sm:gap-3">
                  <dt className="w-40 shrink-0 text-text-muted">Open tracking</dt>
                  <dd className="min-w-0 text-text">
                    Off. The sending domain also carries booking confirmations and receipts, and
                    turning tracking on there would rewrite links in those too.
                  </dd>
                </div>
              </dl>
            ) : (
              <Alert tone="danger" title="Marketing email is not configured">
                <div className="space-y-2">
                  <p>Nothing can send until these are set in the hosting environment:</p>
                  <ul className="list-disc space-y-1 pl-5">
                    {readiness.missing.map((item) => (
                      <li key={item} className="break-all">
                        {item}
                      </li>
                    ))}
                  </ul>
                </div>
              </Alert>
            )}
          </CardBody>
        </Card>

      <ConfirmDialog
        open={confirmEnable}
        onClose={() => setConfirmEnable(false)}
        onConfirm={async () => {
          await applySendsEnabled(true)
          setConfirmEnable(false)
        }}
        title="Turn Campaign Sending On"
        message="Any campaign already scheduled for a time that has passed will start going out at the next send window. Check the campaign list first if you are not sure what is queued."
        confirmLabel="Turn Sending On"
        tone="primary"
      />
    </PageLayout>
  )
}
