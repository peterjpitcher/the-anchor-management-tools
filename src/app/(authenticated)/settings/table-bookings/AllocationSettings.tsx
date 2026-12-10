'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardHeader,
  Checkbox,
  FormFooter,
  Input,
  PageLoading,
  Section,
  Textarea,
  toast,
} from '@/ds'

/**
 * Everything that decides how tables are handed out.
 *
 * Before this existed, the seating order of the pub was alphabetical by table name, and changing a
 * turn time or a hold needed a developer. Each section saves on its own, carrying a revision so a
 * stale tab loses cleanly instead of overwriting half of someone else's change.
 *
 * Validation is duplicated deliberately: the same rules run in the database, which is the only
 * place that can be authoritative. What is here is for a fast, readable error, not for safety.
 */

type SettingsBag = Record<string, { value: unknown } | undefined>
type Revisions = Record<string, number>

type SectionKey =
  | 'turn_times' | 'kitchen_pacing' | 'outside'
  | 'drinks' | 'party_limits' | 'holds' | 'messages'

/** Each card saves on its own, so its button names what it saves (UI_UX.md: "Save Opening Hours"). */
const SECTION_SAVE_LABEL: Record<SectionKey, string> = {
  turn_times: 'Save Turn Times',
  kitchen_pacing: 'Save Kitchen Pacing',
  outside: 'Save Outside Seating',
  drinks: 'Save Drinks Bookings',
  party_limits: 'Save Party Size Limits',
  holds: 'Save Holds',
  messages: 'Save Customer Messages',
}

const PUBLIC_REASONS = [
  { key: 'tables_full',  label: 'No table fits', hint: 'Also used when a private booking or maintenance blocks a table. The customer is never told which.' },
  { key: 'kitchen_full', label: 'Kitchen at capacity' },
  { key: 'drinks_full',  label: 'Drinks arrivals full' },
  { key: 'outside_full', label: 'Outside full' },
  { key: 'closed',       label: 'Closed' },
  { key: 'too_late',     label: 'Too close to closing' },
  { key: 'too_large',    label: 'Party too large for online' },
  { key: 'unknown',      label: 'Cannot check right now' },
] as const

function numberOf(bag: SettingsBag, key: string, fallback: number): number {
  const raw = bag[key]?.value
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(n) ? n : fallback
}

function boolOf(bag: SettingsBag, key: string, fallback: boolean): boolean {
  const raw = bag[key]?.value
  return typeof raw === 'boolean' ? raw : fallback
}

function textOf(bag: SettingsBag, key: string, fallback = ''): string {
  const raw = bag[key]?.value
  return typeof raw === 'string' ? raw : fallback
}

export function AllocationSettings() {
  const [bag, setBag] = useState<SettingsBag>({})
  const [revisions, setRevisions] = useState<Revisions>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState<SectionKey | null>(null)
  const [draft, setDraft] = useState<Record<string, string | boolean>>({})
  // Settings that failed to load must never show as the defaults: saving those would overwrite
  // the real values.
  const [loadError, setLoadError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/settings/table-bookings/allocation')
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || 'Failed to load')
      setBag(json.data?.settings || {})
      setRevisions(json.data?.revisions || {})
      setDraft({})
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not load allocation settings')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const valueFor = (key: string, fallback: string | boolean): string | boolean =>
    draft[key] !== undefined ? draft[key] : fallback

  const set = (key: string, value: string | boolean) =>
    setDraft((d) => ({ ...d, [key]: value }))

  async function save(section: SectionKey, keys: string[]) {
    const payload: Record<string, { value: unknown }> = {}
    for (const key of keys) {
      if (draft[key] === undefined) continue
      const raw = draft[key]
      payload[key] =
        typeof raw === 'boolean'
          ? { value: raw }
          : key.startsWith('booking_message_')
            ? { value: raw }
            : { value: Number(raw) }
    }

    if (Object.keys(payload).length === 0) {
      toast.info('Nothing to save in this section')
      return
    }

    setSaving(section)
    try {
      const res = await fetch('/api/settings/table-bookings/allocation', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          section,
          payload,
          expected_revision: revisions[section] ?? 1,
        }),
      })
      const json = await res.json()

      if (res.status === 409) {
        // Somebody else saved while this page was open. Reloading is the honest fix:
        // silently overwriting their change is how settings quietly drift.
        toast.error('These settings were changed by someone else. Reloading the latest.')
        await load()
        return
      }
      if (!res.ok) throw new Error(json.error || 'Could not save')

      toast.success('Saved')
      await load()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save')
    } finally {
      setSaving(null)
    }
  }

  const sectionProps = {
    title: 'Table Allocation',
    description: 'Everything that decides how tables are handed out. Each card saves on its own.',
  }

  if (loading) {
    return (
      <Section {...sectionProps}>
        <PageLoading inline label="Loading allocation settings" />
      </Section>
    )
  }

  if (loadError) {
    return (
      <Section {...sectionProps}>
        <Alert
          tone="danger"
          title="Could not load allocation settings"
          actions={
            <Button size="sm" variant="secondary" onClick={() => void load()}>
              Try Again
            </Button>
          }
        >
          {loadError}
        </Alert>
      </Section>
    )
  }

  const paceRegular = Number(valueFor('kitchen_pace_covers_regular', String(numberOf(bag, 'kitchen_pace_covers_regular', 25))))
  const reserveRegular = Number(valueFor('kitchen_walk_in_reserve_regular', String(numberOf(bag, 'kitchen_walk_in_reserve_regular', 6))))
  const paceSunday = Number(valueFor('kitchen_pace_covers_sunday', String(numberOf(bag, 'kitchen_pace_covers_sunday', 20))))
  const reserveSunday = Number(valueFor('kitchen_walk_in_reserve_sunday', String(numberOf(bag, 'kitchen_walk_in_reserve_sunday', 6))))
  const outsideCount = Number(valueFor('outside_table_count', String(numberOf(bag, 'outside_table_count', 5))))
  const outsideCapacity = Number(valueFor('outside_table_capacity', String(numberOf(bag, 'outside_table_capacity', 8))))
  const sundayUplift = Number(valueFor('turn_time_sunday_uplift_minutes', String(numberOf(bag, 'turn_time_sunday_uplift_minutes', 15))))

  const numberField = (key: string, label: string, fallback: number, hint?: string) => (
    <Input
      id={key}
      label={label}
      hint={hint}
      type="number"
      value={String(valueFor(key, String(numberOf(bag, key, fallback))))}
      onChange={(e) => set(key, e.target.value)}
    />
  )

  const toggleField = (key: string, label: string, fallback: boolean, hint?: string) => (
    <Checkbox
      id={key}
      label={label}
      description={hint}
      checked={Boolean(valueFor(key, boolOf(bag, key, fallback)))}
      onChange={(checked) => set(key, checked)}
    />
  )

  const saveButton = (section: SectionKey, keys: string[]) => (
    <FormFooter>
      <Button variant="primary" onClick={() => void save(section, keys)} loading={saving === section}>
        {SECTION_SAVE_LABEL[section]}
      </Button>
    </FormFooter>
  )

  return (
    <Section {...sectionProps}>
      <div className="space-y-6">
        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="How Long a Table Is Held" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">How long each party keeps their table, and how long it stays unsellable afterwards.</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {numberField('turn_time_minutes_1_2', 'Party of 1 to 2 (minutes)', 90)}
              {numberField('turn_time_minutes_3_4', 'Party of 3 to 4 (minutes)', 105)}
              {numberField('turn_time_minutes_5_6', 'Party of 5 to 6 (minutes)', 120)}
              {numberField('turn_time_minutes_7_plus', 'Party of 7 or more (minutes)', 150)}
              {numberField('turn_time_sunday_uplift_minutes', 'Added on Sundays (minutes)', 15,
                `Sundays become ${90 + sundayUplift}, ${105 + sundayUplift}, ${120 + sundayUplift} and ${150 + sundayUplift} minutes.`)}
              {numberField('turnaround_gap_minutes', 'Turnaround gap (minutes)', 15,
                'Added to the table, never to the time quoted to the guest. Fifteen minutes is the trade norm.')}
            </div>
            <div>
              {toggleField('turn_times_enabled', 'Use these turn times', false,
                'Off means the old flat 2 hours for food and 90 minutes for drinks.')}
            </div>
            {saveButton('turn_times', [
              'turn_time_minutes_1_2','turn_time_minutes_3_4','turn_time_minutes_5_6',
              'turn_time_minutes_7_plus','turn_time_sunday_uplift_minutes','turnaround_gap_minutes',
              'turn_times_enabled',
            ])}
          </CardBody>
        </Card>

        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="Kitchen Pacing (Arrivals)" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">A cap on how many covers ARRIVE in each window. It limits orders hitting the pass, not people still eating.</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {numberField('kitchen_pace_covers_regular', 'Weekday covers per window', 25)}
              {numberField('kitchen_walk_in_reserve_regular', 'Weekday held back for walk-ins', 6)}
              {numberField('kitchen_pace_covers_sunday', 'Sunday covers per window', 20)}
              {numberField('kitchen_walk_in_reserve_sunday', 'Sunday held back for walk-ins', 6)}
              {numberField('kitchen_pacing_window_minutes', 'Window (minutes)', 30)}
            </div>

            {/* The two numbers on their own are easy to confuse. Showing the result they
                produce is the difference between a setting and a guess. */}
            <Alert tone="info" role="status" title="Bookable online per window">
              Weekdays: <strong>{Math.max(0, paceRegular - reserveRegular)}</strong> covers.{' '}
              Sundays: <strong>{Math.max(0, paceSunday - reserveSunday)}</strong> covers.
            </Alert>
            {(paceRegular - reserveRegular <= 0 || paceSunday - reserveSunday <= 0) && (
              <Alert tone="danger">
                That closes online booking completely. The reserve must be smaller than the pace.
              </Alert>
            )}

            <div>
              {toggleField('kitchen_pacing_enabled', 'Cap kitchen arrivals', true)}
            </div>
            {saveButton('kitchen_pacing', [
              'kitchen_pace_covers_regular','kitchen_walk_in_reserve_regular',
              'kitchen_pace_covers_sunday','kitchen_walk_in_reserve_sunday',
              'kitchen_pacing_window_minutes','kitchen_pacing_enabled',
            ])}
          </CardBody>
        </Card>

        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="Outside Seating" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">Garden tables are capped but never individually assigned.</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {numberField('outside_table_count', 'Number of outside tables', 5)}
              {numberField('outside_table_capacity', 'Seats per outside table', 8)}
            </div>
            <Alert tone="info" role="status">
              <strong>{outsideCount * outsideCapacity}</strong> outside seats in total.
            </Alert>
            <p className="text-xs text-text-muted">
              Reducing the seats per table is refused here, because bookings already taken were
              costed at the old size and reducing it would quietly oversell the garden. Ask for the
              re-costing step when you are ready to change it.
            </p>
            {saveButton('outside', ['outside_table_count','outside_table_capacity'])}
          </CardBody>
        </Card>

        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="Drinks Bookings" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">Drinks fill the bar first and overflow into the dining room only when the bar is full.</p>
            <p className="text-sm text-text-muted">A drinks booking keeps its table once booked; nothing moves it to make room for food.</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {numberField('drinks_arrivals_ceiling', 'Drinks covers arriving per window', 40,
                'The website and the staff screen stop offering a time once this many drinks guests arrive around it.')}
            </div>
            {saveButton('drinks', ['drinks_arrivals_ceiling'])}
          </CardBody>
        </Card>

        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="Party Size Limits" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">One limit for every table booking, online and by staff. A bigger group is a private booking.</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {numberField('table_booking_max_party_online', 'Largest party for a table booking', 20)}
            </div>
            {saveButton('party_limits', ['table_booking_max_party_online'])}
          </CardBody>
        </Card>

        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="Holds" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">Tables held back from online booking, and the minimum party sizes, both lapse close to the sitting.</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {numberField('hold_release_lead_hours', 'Release this many hours before', 24,
                'So a couple is never turned away on the night to protect a large party who is not coming.')}
            </div>
            <div>
              {toggleField('table_holds_enabled', 'Honour held and blocked tables', false)}
            </div>
            {saveButton('holds', ['hold_release_lead_hours','table_holds_enabled'])}
          </CardBody>
        </Card>

        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="Making Room" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">
              When a new booking finds no table, move other bookings to other tables to make room, and refuse it only
              when no set of moves works. Nobody is told: guests are never given table names.
            </p>
            <p className="text-sm text-text-muted">
              Never moved: a booking that is pinned, seated, outside, tied to an event or due within the hour. A booking
              keeps its time, and every move follows the same rules as a new booking. At most three bookings move for one
              new booking. The booking&apos;s history shows each move.
            </p>
            <div>
              {toggleField('table_repack_enabled', 'Move other bookings to make room', false)}
            </div>
            {saveButton('holds', ['table_repack_enabled'])}
          </CardBody>
        </Card>

        {/* ---------------------------------------------------------------- */}
        <Card>
          <CardHeader title="What the Customer Is Told" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">Shown on the website when a time is unavailable. Plain text, 200 characters.</p>
            <div className="space-y-4">
              {PUBLIC_REASONS.map((reason) => (
                <Textarea
                  key={reason.key}
                  id={`booking_message_${reason.key}`}
                  label={reason.label}
                  hint={'hint' in reason ? reason.hint : undefined}
                  rows={2}
                  maxLength={200}
                  value={String(valueFor(`booking_message_${reason.key}`, textOf(bag, `booking_message_${reason.key}`)))}
                  onChange={(e) => set(`booking_message_${reason.key}`, e.target.value)}
                />
              ))}
            </div>
            {saveButton('messages', PUBLIC_REASONS.map((r) => `booking_message_${r.key}`))}
          </CardBody>
        </Card>
      </div>
    </Section>
  )
}
