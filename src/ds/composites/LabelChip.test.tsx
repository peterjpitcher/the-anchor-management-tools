import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { LabelChip, labelChipColours, relativeLuminance } from './LabelChip'

function parseRgb(value: string): [number, number, number] {
  const match = value.match(/rgb\((\d+), (\d+), (\d+)\)/)
  if (!match) throw new Error(`not rgb: ${value}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function contrast(a: string, b: string): number {
  const [light, dark] = [relativeLuminance(parseRgb(a)), relativeLuminance(parseRgb(b))].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

describe('labelChipColours', () => {
  // The yellow label (#F59E0B) used to draw yellow text on a pale yellow tint, about 2:1.
  it.each(['#F59E0B', '#FFFF00', '#10B981', '#3B82F6', '#EF4444', '#FFFFFF', '#000000', '#abc'])(
    'gives %s text that meets 4.5:1 on its tint',
    (colour) => {
      const { background, foreground } = labelChipColours(colour)
      expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5)
    },
  )

  it('keeps a dark colour as its own text colour', () => {
    expect(labelChipColours('#1E3A8A').foreground).toBe('rgb(30, 58, 138)')
  })

  it('falls back to neutral tokens for an unreadable colour', () => {
    expect(labelChipColours('not-a-colour')).toEqual({
      background: 'var(--color-surface-2)',
      foreground: 'var(--color-text-muted)',
    })
    expect(labelChipColours(null).foreground).toBe('var(--color-text-muted)')
  })
})

describe('LabelChip', () => {
  it('shows the name, the auto marker, and no remove button without onRemove', () => {
    render(<LabelChip name="VIP" color="#F59E0B" autoAssigned />)
    expect(screen.getByText('VIP')).toBeInTheDocument()
    expect(screen.getByText('(auto)')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('names the remove button after the label and calls onRemove', () => {
    const onRemove = vi.fn()
    render(<LabelChip name="VIP" color="#F59E0B" onRemove={onRemove} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove VIP' }))
    expect(onRemove).toHaveBeenCalledTimes(1)
  })
})
