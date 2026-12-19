import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

import { InsightsWindowPicker } from '@/app/(authenticated)/customers/insights/_components/InsightsWindowPicker'

const OPTIONS = [
  { key: '30d' as const, label: '30 days' },
  { key: '90d' as const, label: '90 days' },
]

describe('InsightsWindowPicker', () => {
  it('navigates to the chosen window and ignores the current one', () => {
    render(<InsightsWindowPicker options={OPTIONS} value="30d" />)
    fireEvent.click(screen.getByRole('radio', { name: '30 days' }))
    expect(push).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('radio', { name: '90 days' }))
    expect(push).toHaveBeenCalledWith('/customers/insights?window=90d')
  })
})
