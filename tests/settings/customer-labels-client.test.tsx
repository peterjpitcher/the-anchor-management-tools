import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import CustomerLabelsClient from '@/app/(authenticated)/settings/customer-labels/CustomerLabelsClient'
import type { CustomerLabel } from '@/app/actions/customer-labels'

const mocks = vi.hoisted(() => ({
  getCustomerLabels: vi.fn(),
  createCustomerLabel: vi.fn(),
}))

vi.mock('@/ds/primitives/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

vi.mock('@/app/actions/customer-labels', () => ({
  getCustomerLabels: mocks.getCustomerLabels,
  createCustomerLabel: mocks.createCustomerLabel,
  updateCustomerLabel: vi.fn(),
  deleteCustomerLabel: vi.fn(),
  applyLabelsRetroactively: vi.fn(),
}))

const VIP = {
  id: 'label-1',
  name: 'VIP',
  description: null,
  color: '#10B981',
  icon: 'star',
  auto_apply_rules: {},
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
} as unknown as CustomerLabel

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCustomerLabels.mockResolvedValue({ data: [VIP] })
})

describe('customer labels settings', () => {
  it('trusts an empty list from the server and does not read the labels again on mount', () => {
    render(<CustomerLabelsClient initialLabels={[]} canManage />)

    expect(screen.getByText('No customer labels yet')).toBeInTheDocument()
    expect(mocks.getCustomerLabels).not.toHaveBeenCalled()
  })

  it('names each row action after its label and draws delete in danger', () => {
    render(<CustomerLabelsClient initialLabels={[VIP]} canManage />)

    expect(screen.getByRole('button', { name: 'Edit VIP' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete VIP' })).toHaveClass('bg-danger')
  })

  it('saves once however many times Create Label is pressed', async () => {
    let finish: (value: { data: CustomerLabel }) => void = () => {}
    mocks.createCustomerLabel.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    render(<CustomerLabelsClient initialLabels={[VIP]} canManage />)

    fireEvent.click(screen.getAllByRole('button', { name: 'New Label' })[0])
    const dialog = screen.getByRole('dialog', { name: 'New Label' })
    fireEvent.change(within(dialog).getByLabelText(/Name/), { target: { value: 'Regulars' } })
    const form = dialog.querySelector('form') as HTMLFormElement
    fireEvent.submit(form)
    fireEvent.submit(form)

    expect(mocks.createCustomerLabel).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /Create Label/ })).toBeDisabled())

    finish({ data: VIP })
    await waitFor(() => expect(mocks.getCustomerLabels).toHaveBeenCalledTimes(1))
  })
})
