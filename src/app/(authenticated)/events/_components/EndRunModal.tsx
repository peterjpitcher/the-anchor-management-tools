'use client'

import { useEffect, useState } from 'react'
import {
  Button,
  DateTimePicker,
  Field,
  FormFooter,
  Modal,
} from '@/ds'
import { formatSeriesTime } from '@/lib/events/series'
import { endEventSeries, type EventSeriesListItem } from '@/app/actions/event-series'
import { formatSeriesDate, showResult } from './series-panel-helpers'

export function EndRunModal({
  series, onClose, onSaved,
}: { series: EventSeriesListItem | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const [lastDate, setLastDate] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setLastDate(series?.endsOn ?? '')
  }, [series])

  if (!series) return null
  const restarting = series.status === 'ended'

  async function save(value: string | null) {
    if (!series) return
    setSaving(true)
    try {
      const result = await endEventSeries({ seriesId: series.id, lastDate: value })
      if (showResult(result, value ? `Runs until ${formatSeriesDate(value)}` : 'Carries on with no last date')) await onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={restarting ? `Restart ${series.name}` : `End the run: ${series.name}`}
      description={
        restarting
          ? 'Set a new last date, or carry on with none.'
          : `It still runs on the last date, then shows as ended. Runs ${formatSeriesTime(series.startTime)} to ${formatSeriesTime(series.endTime)}.`
      }
      footer={
        <FormFooter>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          {(series.endsOn || restarting) && (
            <Button type="button" variant="secondary" loading={saving} onClick={() => void save(null)}>
              Carry on with no last date
            </Button>
          )}
          <Button type="button" variant="primary" loading={saving} disabled={!lastDate} onClick={() => void save(lastDate)}>
            Set last date
          </Button>
        </FormFooter>
      }
    >
      <Field label="Last date">
        <DateTimePicker type="date" value={lastDate} onChange={(v: string) => setLastDate(v)} />
      </Field>
    </Modal>
  )
}
