import { cloneElement, isValidElement, useId } from 'react'
import { cn } from '@/lib/utils'

/* Server safe: no 'use client'. It shows on hover and on keyboard focus through CSS alone. */

interface TooltipProps {
  content: string
  children: React.ReactNode
  side?: 'top' | 'bottom' | 'left' | 'right'
}

const sideStyles: Record<string, string> = {
  top: 'bottom-full left-1/2 -translate-x-1/2 mb-2',
  bottom: 'top-full left-1/2 -translate-x-1/2 mt-2',
  left: 'right-full top-1/2 -translate-y-1/2 mr-2',
  right: 'left-full top-1/2 -translate-y-1/2 ml-2',
}

export function Tooltip({ content, children, side = 'top' }: TooltipProps) {
  const id = useId()
  // The tip describes its trigger, so a screen reader reads it when the trigger is focused.
  const trigger = isValidElement<{ 'aria-describedby'?: string }>(children)
    ? cloneElement(children, {
        'aria-describedby': [children.props['aria-describedby'], id].filter(Boolean).join(' '),
      })
    : children

  return (
    <span className="relative group/tooltip inline-flex">
      {trigger}
      <span
        id={id}
        className={cn(
          'absolute z-50 pointer-events-none',
          'px-2 py-1 text-xs font-medium text-on-dark bg-text rounded-md',
          'opacity-0 group-hover/tooltip:opacity-100 group-focus-within/tooltip:opacity-100 transition-opacity duration-150',
          'whitespace-nowrap',
          sideStyles[side]
        )}
        role="tooltip"
      >
        {content}
      </span>
    </span>
  )
}
