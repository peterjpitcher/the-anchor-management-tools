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
  const groupRef = React.useRef<HTMLDivElement>(null)
  // A radio group is one tab stop: Tab lands on the picked option (or the first when none is
  // picked) and the arrow keys, Home and End move the choice, as native radios do.
  const activeIndex = options.findIndex((option) => option.id === value)
  const tabStop = activeIndex >= 0 ? activeIndex : 0

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % options.length
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + options.length) % options.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = options.length - 1
    if (next === null) return
    event.preventDefault()
    const buttons = groupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    buttons?.[next]?.focus()
    onChange(options[next].id)
  }

  return (
    <div
      className={cn(
        // On a narrow screen the options scroll sideways rather than wrapping their labels
        // onto several lines.
        'inline-flex max-w-full overflow-x-auto bg-surface-2 p-0.5 rounded-default border border-border',
        className,
      )}
      ref={groupRef}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    >
      {options.map((option, index) => {
        const isActive = option.id === value

        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={isActive}
            tabIndex={index === tabStop ? 0 : -1}
            className={cn(
              'shrink-0 whitespace-nowrap text-ui font-medium rounded-sm transition-all duration-150 focus-visible:outline-hidden focus-visible:shadow-ring',
              size === 'sm' ? 'px-2 py-0.5' : 'px-3 py-1',
              isActive
                ? 'bg-surface text-text shadow-sm'
                : 'text-text-muted hover:text-text',
              optionClassName,
            )}
            onClick={() => onChange(option.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
