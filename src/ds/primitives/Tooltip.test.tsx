import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Tooltip } from './Tooltip'

describe('Tooltip', () => {
  it('describes its trigger and shows on keyboard focus as well as hover', () => {
    render(
      <Tooltip content="Refresh the list">
        <button type="button" aria-describedby="existing">Refresh</button>
      </Tooltip>,
    )
    const button = screen.getByRole('button', { name: 'Refresh' })
    const tip = screen.getByRole('tooltip', { hidden: true })
    expect(button.getAttribute('aria-describedby')).toBe(`existing ${tip.id}`)
    expect(tip).toHaveClass('group-hover/tooltip:opacity-100', 'group-focus-within/tooltip:opacity-100')
  })
})
