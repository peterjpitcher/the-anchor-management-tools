import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Stat } from '@/ds'
import { attentionCountTone, eventFillBadge, revenueChangeTone } from '@/app/(authenticated)/dashboard/_shared/status-ui'

describe('dashboard figure tones', () => {
  it('colours a revenue change by its sign, and leaves "--" plain', () => {
    expect(revenueChangeTone('+4.2%')).toBe('success')
    expect(revenueChangeTone('+0.0%')).toBe('success')
    expect(revenueChangeTone('-3.0%')).toBe('danger')
    expect(revenueChangeTone('--')).toBe('default')
  })

  it('turns a count that needs someone amber once it is above zero', () => {
    expect(attentionCountTone(0)).toBe('default')
    expect(attentionCountTone(3)).toBe('warning')
  })

  it('puts the colour on the figure itself', () => {
    render(<Stat label="Week vs last" value="-3.0%" tone={revenueChangeTone('-3.0%')} />)
    expect(screen.getByText('-3.0%')).toHaveClass('text-danger-fg')
  })
})

describe('upcoming event fill badge', () => {
  it('measures against the capacity when there is one', () => {
    expect(eventFillBadge(58, 60)?.text).toBe('Near full')
    expect(eventFillBadge(40, 60)?.text).toBe('On track')
    expect(eventFillBadge(5, 60)?.text).toBe('Open')
  })

  it('invents no fill when the event has no capacity set', () => {
    expect(eventFillBadge(12, null)).toBeNull()
    expect(eventFillBadge(12, undefined)).toBeNull()
    expect(eventFillBadge(12, 0)).toBeNull()
  })
})
