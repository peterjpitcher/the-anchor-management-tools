'use client'

import React from 'react'
import { cn } from '@/lib/utils'

/* ------------------------------------------------------------------ */
/*  Segmented: inline button group with active highlight              */
/* ------------------------------------------------------------------ */

interface SegmentedOption {
  id: string
  label: string
}

interface SegmentedProps {
  options: SegmentedOption[]
  value: string
  onChange: (id: string) => void
  size?: 'sm' | 'md'
  className?: string
  /** Extra classes for every option button, such as a touch-height floor. */
  optionClassName?: string
  /** Names the group for screen readers when no visible heading does. */
  'aria-label'?: string
  /** The id of a visible heading or label that names the group. */
  'aria-labelledby'?: string
}

export function Segmented({
  options,
  value,
  onChange,
  size = 'md',
  className,
  optionClassName,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: SegmentedProps) {
  return (
    <div
      className={cn(
        // On a narrow screen the options scroll sideways rather than wrapping their labels
        // onto several lines.
        'inline-flex max-w-full overflow-x-auto bg-surface-2 p-0.5 rounded-default border border-border',
        className,
      )}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    >
      {options.map((option) => {
        const isActive = option.id === value

        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={isActive}
            className={cn(
              'shrink-0 whitespace-nowrap text-ui font-medium rounded-sm transition-all duration-150 focus-visible:outline-hidden focus-visible:shadow-ring',
              size === 'sm' ? 'px-2 py-0.5' : 'px-3 py-1',
              isActive
                ? 'bg-surface text-text shadow-sm'
                : 'text-text-muted hover:text-text',
              optionClassName,
            )}
            onClick={() => onChange(option.id)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
