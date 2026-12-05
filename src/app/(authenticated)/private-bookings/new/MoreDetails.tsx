'use client'

import type { ReactNode, Ref } from 'react'
import { Button, Icon } from '@/ds'

interface MoreDetailsProps {
  open: boolean
  onToggle: () => void
  /** What sits inside, in a few words. */
  hint: string
  /** How many hidden fields have been filled; shown only while collapsed. */
  filledCount: number
  /** The panel element, so the page can find the fields inside it. */
  panelRef?: Ref<HTMLDivElement>
  children: ReactNode
}

/**
 * A disclosure that hides its content without unmounting it. The design-system Accordion
 * unmounts a closed panel, which would drop every value typed into it from the form data, so this
 * keeps the panel in the page and uses the `hidden` attribute instead. A collapsed field still
 * submits its default or entered value.
 */
export function MoreDetails({ open, onToggle, hint, filledCount, panelRef, children }: MoreDetailsProps) {
  return (
    <div>
      <Button
        type="button"
        variant="secondary"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls="private-booking-more-details"
        iconRight={<Icon name={open ? 'chevronUp' : 'chevronDown'} size={20} className="block" />}
        className="h-auto min-h-btn-h w-full justify-between gap-3 py-2 text-left"
      >
        <span className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
          <span className="font-semibold">More details</span>
          <span className="font-normal text-text-muted">{hint}</span>
        </span>
        {!open && filledCount > 0 && <span className="ml-auto font-medium">{filledCount} filled</span>}
      </Button>
      <div
        id="private-booking-more-details"
        ref={panelRef}
        hidden={!open}
        className="mt-6 space-y-6"
      >
        {children}
      </div>
    </div>
  )
}
