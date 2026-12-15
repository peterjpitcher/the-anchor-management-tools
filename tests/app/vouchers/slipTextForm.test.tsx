// The "words on the printed slip" form on a type's rules page (A19).
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { refresh, updateVoucherTypeSlipText } = vi.hoisted(() => ({ refresh: vi.fn(), updateVoucherTypeSlipText: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }),
  usePathname: () => '/vouchers/types/food-10/rules',
}))
vi.mock('@/app/actions/voucher-slips', () => ({ updateVoucherTypeSlipText }))

import { SlipTextForm } from '@/app/(authenticated)/vouchers/types/[id]/rules/SlipTextForm'

beforeEach(() => {
  refresh.mockReset()
  updateVoucherTypeSlipText.mockReset()
})

const EMPTY_WARNING = 'This voucher cannot be made at the till or printed on a slip until it has words for the slip.'

describe('SlipTextForm', () => {
  it('warns when there are no words, and counts characters', () => {
    render(<SlipTextForm typeId="food-10" displayTitle="£10 food" initialText={null} />)
    expect(screen.getByText(EMPTY_WARNING)).toBeTruthy()
    expect(screen.getByTestId('slip-text-counter').textContent).toBe('0 of 140 characters')

    fireEvent.change(screen.getByLabelText('Words on the printed slip'), { target: { value: 'Ten pounds.' } })
    expect(screen.queryByText(EMPTY_WARNING)).toBeNull()
    expect(screen.getByTestId('slip-text-counter').textContent).toBe('11 of 140 characters')
  })

  it('cannot save more than 140 characters', () => {
    render(<SlipTextForm typeId="food-10" displayTitle="£10 food" initialText={null} />)
    fireEvent.change(screen.getByLabelText('Words on the printed slip'), { target: { value: 'a'.repeat(141) } })
    expect((screen.getByRole('button', { name: /save slip words/i }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/140 characters or fewer/)).toBeTruthy()
  })

  it('saves the words', async () => {
    updateVoucherTypeSlipText.mockResolvedValue({ success: true, data: { slipText: 'Ten pounds.' } })
    render(<SlipTextForm typeId="food-10" displayTitle="£10 food" initialText={null} />)
    fireEvent.change(screen.getByLabelText('Words on the printed slip'), { target: { value: ' Ten pounds. ' } })
    fireEvent.click(screen.getByRole('button', { name: /save slip words/i }))

    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(updateVoucherTypeSlipText).toHaveBeenCalledWith({ typeId: 'food-10', slipText: 'Ten pounds.' })
  })

  it('shows the refusal and does not refresh when the save fails', async () => {
    updateVoucherTypeSlipText.mockResolvedValue({ error: 'Could not save the words. Try again.' })
    render(<SlipTextForm typeId="food-10" displayTitle="£10 food" initialText="Ten pounds." />)
    fireEvent.click(screen.getByRole('button', { name: /save slip words/i }))

    expect(await screen.findByText('Could not save the words. Try again.')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('clears the words when emptied', async () => {
    updateVoucherTypeSlipText.mockResolvedValue({ success: true, data: { slipText: null } })
    render(<SlipTextForm typeId="food-10" displayTitle="£10 food" initialText="Ten pounds." />)
    fireEvent.change(screen.getByLabelText('Words on the printed slip'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /save slip words/i }))
    await waitFor(() => expect(updateVoucherTypeSlipText).toHaveBeenCalledWith({ typeId: 'food-10', slipText: null }))
  })
})
