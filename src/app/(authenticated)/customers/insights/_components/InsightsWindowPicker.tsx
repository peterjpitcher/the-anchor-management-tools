'use client'

import { useOptimistic, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Segmented, Spinner } from '@/ds'
import type { CustomerInsightsWindow } from '@/lib/analytics/customer-insights'

export interface InsightsWindowPickerProps {
  options: Array<{ key: CustomerInsightsWindow; label: string }>
  value: CustomerInsightsWindow
}

/**
 * The time window for Customers Insights (30 days, 90 days, 12 months). It switches the view of
 * the same figures, so it is a Segmented header action. The window lives in the URL
 * (`?window=`), which the server page reads, so a choice navigates rather than holding state.
 * The navigation runs in a transition, so the choice shows at once with a spinner beside it
 * while the server builds the new figures.
 */
export function InsightsWindowPicker({ options, value }: InsightsWindowPickerProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  // The chosen window shows straight away; it settles to the server's value once the page loads.
  const [shownValue, setShownValue] = useOptimistic(value)

  return (
    <div className="inline-flex items-center gap-2" aria-busy={isPending || undefined}>
      {isPending && (
        <span role="status" className="inline-flex items-center">
          <Spinner size="sm" />
          <span className="sr-only">Loading figures</span>
        </span>
      )}
      <Segmented
        aria-label="Time window"
        size="sm"
        options={options.map((option) => ({ id: option.key, label: option.label }))}
        value={shownValue}
        onChange={(id) => {
          if (id === shownValue) return
          startTransition(() => {
            setShownValue(id as CustomerInsightsWindow)
            router.push(`/customers/insights?window=${id}`)
          })
        }}
      />
    </div>
  )
}
