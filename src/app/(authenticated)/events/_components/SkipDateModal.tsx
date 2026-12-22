'use client'

import { useEffect, useState } from 'react'
import {
  Button,
  DateTimePicker,
  Field,
  FormFooter,
  Input,
  Modal,
  Select,
} from '@/ds'
import {
  describeSeriesSchedule,
  isSeriesWeekday,
  isoWeekdayName,
} from '@/lib/events/series'
import { skipEventSeriesDate, type EventSeriesListItem } from '@/app/actions/event-series'
import { formatSeriesDate, showResult } from './series-panel-helpers'

export function SkipDateModal({
  series, onClose, onSaved,
}: { series: EventSeriesListItem | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const [picked, setPicked] = useState('')
  const [typed, setTyped] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setPicked('')
    setTyped('')
    setReason('')
  }, [series])

  if (!series) return null
  const options = [
    { value: '', label: 'Pick a date' },
    ...series.upcoming.slice(0, 12).map((o) => ({ value: o.date, label: formatSeriesDate(o.date) })),
  ]
  const date = typed || picked
  const wrongDay = Boolean(typed) && !isSeriesWeekday(series, typed)

  async function save() {
    if (!series || !date) return
    setSaving(true)
    try {
      const result = await skipEventSeriesDate({ seriesId: series.id, date, reason: reason || null })
      if (showResult(result, `${formatSeriesDate(date)} skipped`)) await onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`Skip a date: ${series.name}`}
      description={`Runs ${describeSeriesSchedule(series).replace(/^Every/, 'every')}`}
      footer={
        <FormFooter>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="button" variant="primary" loading={saving} disabled={!date || wrongDay} onClick={() => void save()}>
            Skip this date
          </Button>
        </FormFooter>
      }
    >
      <div className="space-y-4">
        <Select label="Next twelve dates" value={picked} onChange={(e) => setPicked(e.target.value)} options={options} />
        <Field
          label="Or type a date"
          error={wrongDay ? `That is not a ${isoWeekdayName(series.weekday)}` : undefined}
        >
          <DateTimePicker type="date" value={typed} onChange={(v: string) => setTyped(v)} />
        </Field>
        <Field label="Reason (staff only)" hint="Not shown to customers.">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}
