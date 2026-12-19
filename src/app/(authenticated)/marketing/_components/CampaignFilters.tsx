'use client'

import { useState } from 'react'

import { Button, Field, SearchInput, Select } from '@/ds'

import { useListNavigate } from './ListTransition'

export interface CampaignFilterValues {
  search: string
  status: string
  audience: string
  sort: string
}

const STATUS_OPTIONS = [
  { value: 'upcoming', label: 'Scheduled and drafts' },
  { value: 'all', label: 'All statuses' },
  { value: 'draft', label: 'Draft' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'sending', label: 'Sending' },
  { value: 'paused', label: 'Paused' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
]

const AUDIENCE_OPTIONS = [
  { value: '', label: 'All audiences' },
  { value: 'customer', label: 'Guests' },
  { value: 'business', label: 'Business contacts' },
]

const SORT_OPTIONS = [
  { value: 'scheduled_asc', label: 'Send date: earliest first' },
  { value: 'scheduled_desc', label: 'Send date: latest first' },
  { value: 'newest', label: 'Created: newest first' },
  { value: 'oldest', label: 'Created: oldest first' },
  { value: 'name_asc', label: 'Campaign name: A to Z' },
  { value: 'name_desc', label: 'Campaign name: Z to A' },
]

const DEFAULTS: CampaignFilterValues = { search: '', status: 'upcoming', audience: '', sort: 'scheduled_asc' }

function hrefFor(values: CampaignFilterValues): string {
  const params = new URLSearchParams({ status: values.status, sort: values.sort })
  const search = values.search.trim()
  if (search) params.set('search', search)
  if (values.audience) params.set('audience', values.audience)
  return `/marketing?${params.toString()}`
}

/**
 * The campaign list's filters. They apply as they change, as the Contacts tab's do: a choice
 * navigates straight away and the search waits until typing pauses. The URL stays the source
 * of truth, so a filtered view can be bookmarked, shared and reached with back and forward.
 */
export function CampaignFilters({ values }: { values: CampaignFilterValues }) {
  const navigate = useListNavigate()
  const [current, setCurrent] = useState(values)

  // Follow the URL when it changes underneath (back and forward, a link). Adjusted during
  // render so stale controls never paint; a trailing space still being typed is kept.
  const valuesKey = JSON.stringify(values)
  const [syncedKey, setSyncedKey] = useState(valuesKey)
  if (syncedKey !== valuesKey) {
    setSyncedKey(valuesKey)
    setCurrent((prev) => ({
      ...values,
      search: prev.search.trim() === values.search ? prev.search : values.search,
    }))
  }

  function apply(next: CampaignFilterValues) {
    setCurrent(next)
    navigate(hrefFor(next))
  }

  const changed =
    current.search.trim() !== DEFAULTS.search ||
    current.status !== DEFAULTS.status ||
    current.audience !== DEFAULTS.audience ||
    current.sort !== DEFAULTS.sort

  return (
    <div className="flex flex-wrap items-end gap-3" role="group" aria-label="Campaign filters">
      <Field label="Search campaigns" className="w-full sm:w-64">
        <SearchInput
          value={current.search}
          debounceDelay={400}
          onChange={(search) => apply({ ...current, search: search.slice(0, 200) })}
          placeholder="Campaign name or subject"
        />
      </Field>
      <div className="w-full sm:w-48">
        <Select
          label="Status"
          options={STATUS_OPTIONS}
          value={current.status}
          onChange={(event) => apply({ ...current, status: event.target.value })}
          fullWidth
        />
      </div>
      <div className="w-full sm:w-48">
        <Select
          label="Audience"
          options={AUDIENCE_OPTIONS}
          value={current.audience}
          onChange={(event) => apply({ ...current, audience: event.target.value })}
          fullWidth
        />
      </div>
      <div className="w-full sm:w-56">
        <Select
          label="Sort by"
          options={SORT_OPTIONS}
          value={current.sort}
          onChange={(event) => apply({ ...current, sort: event.target.value })}
          fullWidth
        />
      </div>
      {changed && (
        <Button variant="secondary" onClick={() => apply(DEFAULTS)}>
          Reset
        </Button>
      )}
    </div>
  )
}
