'use client'

import { useEffect, useMemo, useState, FormEvent, ChangeEvent } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Badge, Button, Checkbox, Icon, Input, Popover, Segmented, Select } from '@/ds'
import type { ReceiptWorkspaceFilters } from '@/app/actions/receipts'

interface ReceiptFiltersProps {
  filters: {
    status: ReceiptWorkspaceFilters['status'] | 'all'
    direction: 'in' | 'out' | 'all'
    sourceType: 'bank' | 'amex' | 'all'
    cardMember: string
    showOnlyOutstanding: boolean
    groupByVendor: boolean
    missingVendorOnly: boolean
    missingExpenseOnly: boolean
    completedWithoutReceipt: boolean
    doneOnly?: boolean
    search: string
    month?: string
  }
  availableMonths: string[]
  availableCardMembers: string[]
}

type LocalFilters = ReceiptFiltersProps['filters']

function formatMonthLabel(value: string) {
  const [year, month] = value.split('-').map((part) => Number.parseInt(part, 10))
  if (!Number.isFinite(year) || !Number.isFinite(month)) {
    return value
  }
  const date = new Date(Date.UTC(year, (month ?? 1) - 1, 1))
  if (Number.isNaN(date.getTime())) {
    return value
  }
  return date.toLocaleDateString('en-GB', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

export function ReceiptFilters({ filters, availableMonths, availableCardMembers }: ReceiptFiltersProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [localFilters, setLocalFilters] = useState<LocalFilters>(filters)

  useEffect(() => {
    setLocalFilters(filters)
  }, [
    filters.status,
    filters.direction,
    filters.sourceType,
    filters.cardMember,
    filters.showOnlyOutstanding,
    filters.groupByVendor,
    filters.missingVendorOnly,
    filters.missingExpenseOnly,
    filters.completedWithoutReceipt,
    filters.doneOnly,
    filters.search,
    filters.month,
  ])

  const monthOptions = useMemo(() => {
    const result: string[] = []
    const seen = new Set<string>()
      ; (availableMonths ?? []).forEach((value) => {
        if (!value || seen.has(value)) return
        seen.add(value)
        result.push(value)
      })
    if (localFilters.month && !seen.has(localFilters.month)) {
      result.push(localFilters.month)
    }
    return result.sort((a, b) => b.localeCompare(a))
  }, [availableMonths, localFilters.month])

  const directionOptions = useMemo(() => (
    [
      { value: 'all', label: 'All directions' },
      { value: 'out', label: 'Money out' },
      { value: 'in', label: 'Money in' },
    ]
  ), [])

  const sourceOptions = useMemo(() => (
    [
      { value: 'all', label: 'All sources' },
      { value: 'bank', label: 'Bank' },
      { value: 'amex', label: 'Amex' },
    ]
  ), [])

  const cardMemberOptions = useMemo(() => (
    [
      { value: '', label: 'All cardholders' },
      ...availableCardMembers.map((name) => ({ value: name, label: name })),
    ]
  ), [availableCardMembers])

  function updateQuery(next: Record<string, string | null>) {
    const params = new URLSearchParams(searchParams.toString())
    Object.entries(next).forEach(([key, value]) => {
      if (value === null || value === '' || value === 'all') {
        params.delete(key)
      } else {
        params.set(key, value)
      }
    })
    params.delete('page')
    const query = params.toString()
    router.replace(`/receipts${query ? `?${query}` : ''}`, { scroll: false })
  }

  function applyFilters(nextFilters: LocalFilters) {
    setLocalFilters(nextFilters)
    updateQuery({
      status: nextFilters.status ?? null,
      direction: nextFilters.direction,
      source: nextFilters.sourceType,
      cardMember: nextFilters.cardMember || null,
      // Written only when it differs from what the page would choose by itself: pending only on
      // the main list, every status on the Needs tabs and the review of completed transactions.
      outstanding:
        nextFilters.showOnlyOutstanding ===
        !(nextFilters.missingVendorOnly || nextFilters.missingExpenseOnly || nextFilters.completedWithoutReceipt)
          ? null
          : nextFilters.showOnlyOutstanding
            ? '1'
            : '0',
      groupByVendor: nextFilters.groupByVendor ? null : '0',
      needsVendor: nextFilters.missingVendorOnly ? '1' : null,
      needsExpense: nextFilters.missingExpenseOnly ? '1' : null,
      noReceipt: nextFilters.completedWithoutReceipt ? '1' : null,
      done: nextFilters.doneOnly ? '1' : null,
      search: nextFilters.search.trim() || null,
      month: nextFilters.month ?? null,
    })
  }

  function handleDirectionChange(event: ChangeEvent<HTMLSelectElement>) {
    applyFilters({ ...localFilters, direction: event.target.value as LocalFilters['direction'] })
  }

  function handleSourceChange(event: ChangeEvent<HTMLSelectElement>) {
    const newSourceType = event.target.value as LocalFilters['sourceType']
    const shouldClearCardMember = newSourceType !== 'amex'
    applyFilters({
      ...localFilters,
      sourceType: newSourceType,
      cardMember: shouldClearCardMember ? '' : localFilters.cardMember,
    })
  }

  function handleCardMemberChange(event: ChangeEvent<HTMLSelectElement>) {
    applyFilters({ ...localFilters, cardMember: event.target.value })
  }

  function handleMonthSelect(value: string | undefined) {
    if (value === localFilters.month) return
    applyFilters({ ...localFilters, month: value })
  }

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    applyFilters({ ...localFilters, search: localFilters.search.trim() })
  }

  /**
   * The status switch, mapped onto the filters the list already has:
   * Outstanding is the default list (no `status`, outstanding only), All is every status
   * (`outstanding=0`), Done is `done=1&outstanding=0` (every finished status). Each one also steps out of the
   * "completed without a receipt" review, which is its own view.
   */
  function handleViewChange(id: string) {
    const base = { ...localFilters, completedWithoutReceipt: false, doneOnly: false }
    if (id === 'outstanding') {
      applyFilters({ ...base, status: 'all', showOnlyOutstanding: true })
    } else if (id === 'done') {
      applyFilters({ ...base, status: 'all', doneOnly: true, showOnlyOutstanding: false })
    } else {
      applyFilters({ ...base, status: 'all', showOnlyOutstanding: false })
    }
  }

  /**
   * "Needs expense type" and "Needs vendor" look at every status, as the Needs tabs do: a
   * completed payment with no vendor still needs one. Turning one on therefore steps out of
   * Outstanding, and turning the last one off goes back to it.
   */
  function handleNeedsChange(change: Partial<Pick<LocalFilters, 'missingExpenseOnly' | 'missingVendorOnly'>>) {
    const next = { ...localFilters, ...change }
    const anyNeeds = next.missingExpenseOnly || next.missingVendorOnly
    applyFilters({ ...next, showOnlyOutstanding: !anyNeeds && !next.completedWithoutReceipt })
  }

  function handleGroupByVendorToggle(checked: boolean) {
    applyFilters({ ...localFilters, groupByVendor: checked })
  }

  const viewValue = selectedView(localFilters)
  const moreActiveCount = countMoreFilters(localFilters)
  const anythingActive =
    moreActiveCount > 0 ||
    Boolean(localFilters.month) ||
    Boolean(localFilters.search.trim()) ||
    (localFilters.status ?? 'all') !== 'all' ||
    localFilters.completedWithoutReceipt ||
    Boolean(localFilters.doneOnly) ||
    !localFilters.showOnlyOutstanding !== (localFilters.missingVendorOnly || localFilters.missingExpenseOnly)

  function clearAll() {
    // Back to the plain list. Grouping is a way of looking, not a filter, so it is kept.
    router.replace(localFilters.groupByVendor ? '/receipts' : '/receipts?groupByVendor=0', { scroll: false })
  }

  const moreFilters = (
    <Popover
      label="More filters"
      width="lg"
      trigger={
        <Button variant="secondary" icon={<Icon name="filter" size={16} />}>
          More filters
          {moreActiveCount > 0 && (
            <Badge tone="primary" size="sm" className="ml-2">
              {moreActiveCount}
              <span className="sr-only"> active</span>
            </Badge>
          )}
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        <Select label="Direction" value={localFilters.direction ?? 'all'} onChange={handleDirectionChange} options={directionOptions} />
        <Select label="Source" value={localFilters.sourceType ?? 'all'} onChange={handleSourceChange} options={sourceOptions} />
        {availableCardMembers.length > 0 && localFilters.sourceType === 'amex' && (
          <Select label="Cardholder" value={localFilters.cardMember ?? ''} onChange={handleCardMemberChange} options={cardMemberOptions} />
        )}
        <Checkbox
          label="Needs expense type"
          checked={localFilters.missingExpenseOnly}
          onChange={(checked) => handleNeedsChange({ missingExpenseOnly: checked })}
        />
        <Checkbox
          label="Needs vendor"
          checked={localFilters.missingVendorOnly}
          onChange={(checked) => handleNeedsChange({ missingVendorOnly: checked })}
        />
      </div>
    </Popover>
  )

  // The month breakdown: one button per month, so a click shows that month's payments.
  const monthBar = monthOptions.length > 0 && (
    <nav aria-label="Months" className="w-full">
      <div className="flex w-full flex-nowrap items-center gap-2 overflow-x-auto pb-1" style={{ WebkitOverflowScrolling: 'touch' }}>
        <Button
          variant={!localFilters.month ? 'secondary' : 'ghost'}
          size="sm"
          aria-pressed={!localFilters.month}
          onClick={() => handleMonthSelect(undefined)}
          className="flex-shrink-0 whitespace-nowrap"
        >
          All time
        </Button>
        {monthOptions.map((monthValue) => {
          const isActive = monthValue === localFilters.month
          return (
            <Button
              key={monthValue}
              variant={isActive ? 'secondary' : 'ghost'}
              size="sm"
              aria-pressed={isActive}
              onClick={() => handleMonthSelect(monthValue)}
              className="flex-shrink-0 whitespace-nowrap"
            >
              {formatMonthLabel(monthValue)}
            </Button>
          )
        })}
      </div>
    </nav>
  )

  return (
    <div className="flex flex-wrap items-end gap-3">
      {monthBar}
      <form onSubmit={handleSearchSubmit} className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-end">
        <Input
          aria-label="Search"
          name="search"
          placeholder="Description, vendor, note or amount"
          value={localFilters.search ?? ''}
          onChange={(event) => setLocalFilters((current) => ({ ...current, search: event.target.value }))}
          className="sm:w-72"
        />
        <Button type="submit" variant="secondary">Search</Button>
      </form>
      <Segmented
        aria-label="Which payments to show"
        value={viewValue}
        onChange={handleViewChange}
        options={[
          { id: 'outstanding', label: 'Outstanding' },
          { id: 'all', label: 'All' },
          { id: 'done', label: 'Done' },
        ]}
      />
      {moreFilters}
      <Checkbox label="Group by vendor" checked={localFilters.groupByVendor} onChange={handleGroupByVendorToggle} />
      {anythingActive && (
        <Button variant="ghost" onClick={clearAll}>
          Clear
        </Button>
      )}
    </div>
  )
}

/**
 * Which segment of the status switch is on. A status the switch has no segment for (Can't find,
 * or the completed-without-a-receipt review) leaves none selected rather than claiming one.
 */
export function selectedView(filters: Pick<LocalFilters, 'status' | 'showOnlyOutstanding' | 'completedWithoutReceipt' | 'doneOnly'>): string {
  if (filters.completedWithoutReceipt) return ''
  const status = filters.status ?? 'all'
  if (filters.doneOnly && status === 'all') return 'done'
  // An older address with a bare `status=completed` also reads as Done.
  if (status === 'completed') return 'done'
  if (status !== 'all') return ''
  return filters.showOnlyOutstanding ? 'outstanding' : 'all'
}

/** The filters that live in "More filters", for the count on its button. */
export function countMoreFilters(filters: LocalFilters): number {
  return [
    filters.direction !== 'all',
    filters.sourceType !== 'all',
    Boolean(filters.cardMember),
    filters.missingExpenseOnly,
    filters.missingVendorOnly,
  ].filter(Boolean).length
}
