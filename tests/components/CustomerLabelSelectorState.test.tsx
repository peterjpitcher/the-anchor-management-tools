import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const actions = vi.hoisted(() => ({
  getCustomerLabels: vi.fn(),
  getCustomerLabelAssignments: vi.fn(),
  assignLabelToCustomer: vi.fn(),
  removeLabelFromCustomer: vi.fn(),
}))
vi.mock('@/app/actions/customer-labels', () => actions)

import { useState } from 'react'
import { CustomerLabelSelector } from '@/components/features/customers/CustomerLabelSelector'
import type { CustomerLabel, CustomerLabelAssignment } from '@/app/actions/customer-labels'

const LABELS: CustomerLabel[] = [
  { id: 'l1', name: 'Regular', color: '#336699', created_at: '', updated_at: '' },
  { id: 'l2', name: 'VIP', color: '#F59E0B', created_at: '', updated_at: '' },
]
const ASSIGNMENTS: CustomerLabelAssignment[] = [
  { id: 'a1', customer_id: 'c1', label_id: 'l1', assigned_at: '', auto_assigned: false, label: LABELS[0] },
]

beforeEach(() => {
  vi.clearAllMocks()
  actions.getCustomerLabels.mockResolvedValue({ data: LABELS })
  actions.getCustomerLabelAssignments.mockResolvedValue({ data: ASSIGNMENTS })
  actions.assignLabelToCustomer.mockResolvedValue({ success: true })
  actions.removeLabelFromCustomer.mockResolvedValue({ success: true })
})

describe('CustomerLabelSelector', () => {
  it('loads once even though the caller passes a new onLabelsChange every render', async () => {
    function Parent() {
      const [renders, setRenders] = useState(0)
      return (
        <>
          <button type="button" onClick={() => setRenders((n) => n + 1)}>rerender {renders}</button>
          <CustomerLabelSelector customerId="c1" onLabelsChange={() => undefined} />
        </>
      )
    }
    render(<Parent />)
    await screen.findByText('Regular')
    fireEvent.click(screen.getByRole('button', { name: /rerender/ }))
    fireEvent.click(screen.getByRole('button', { name: /rerender/ }))
    await act(async () => {})
    expect(actions.getCustomerLabelAssignments).toHaveBeenCalledTimes(1)
  })

  it('updates its own list after assign and remove instead of refetching', async () => {
    const user = userEvent.setup()
    const onLabelsChange = vi.fn()
    render(
      <CustomerLabelSelector customerId="c1" canEdit initialLabels={LABELS} initialAssignments={ASSIGNMENTS} onLabelsChange={onLabelsChange} />,
    )

    await user.click(screen.getByRole('button', { name: 'Add Label' }))
    await user.click(screen.getByRole('menuitem', { name: 'VIP' }))
    expect(await screen.findByRole('button', { name: 'Remove VIP' })).toBeInTheDocument()
    expect(onLabelsChange).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ label_id: 'l2' })]))

    await user.click(screen.getByRole('button', { name: 'Remove Regular' }))
    expect(screen.queryByText('Regular')).not.toBeInTheDocument()
    expect(actions.removeLabelFromCustomer).toHaveBeenCalledWith('c1', 'l1')
    expect(actions.getCustomerLabels).not.toHaveBeenCalled()
    expect(actions.getCustomerLabelAssignments).not.toHaveBeenCalled()
  })

  it('shows read-only chips without canEdit', () => {
    render(<CustomerLabelSelector customerId="c1" initialLabels={LABELS} initialAssignments={ASSIGNMENTS} />)
    expect(screen.getByText('Regular')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
