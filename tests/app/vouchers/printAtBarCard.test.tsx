// "Print at the bar" on the voucher page (A19): the button and the words beside it.
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requestVoucherPrint, getVoucherPrintState } = vi.hoisted(() => ({
  requestVoucherPrint: vi.fn(),
  getVoucherPrintState: vi.fn(),
}))
vi.mock('@/app/actions/voucher-slips', () => ({ requestVoucherPrint, getVoucherPrintState }))

import { PrintAtBarCard } from '@/app/(authenticated)/vouchers/[number]/PrintAtBarCard'

beforeEach(() => {
  requestVoucherPrint.mockReset()
  getVoucherPrintState.mockReset()
})

describe('PrintAtBarCard', () => {
  it('shows the reason instead of the button when there is no customer', () => {
    render(<PrintAtBarCard voucherNumber="AN-2612-0042" blockedReason="Add a customer first" initialState={null} />)
    expect(screen.getByTestId('print-blocked-reason').textContent).toBe('Add a customer first')
    expect(screen.queryByRole('button', { name: /print at the bar/i })).toBeNull()
  })

  it('shows the last request beside the reason when printing is blocked', () => {
    render(
      <PrintAtBarCard
        voucherNumber="AN-2612-0042"
        blockedReason="Add a customer first"
        initialState={{ state: 'printed', at: '2026-12-15T14:32:00.000Z' }}
      />
    )
    expect(screen.getByTestId('print-state').textContent).toBe('Last request: Printed at 14:32 on 15 Dec 2026')
  })

  it('asks the till to print and then shows it is waiting', async () => {
    requestVoucherPrint.mockResolvedValue({ success: true, data: { requestId: 'r-1' } })
    getVoucherPrintState.mockResolvedValue({ success: true, data: { state: 'waiting', askedAt: '2026-12-15T14:40:00.000Z' } })
    render(<PrintAtBarCard voucherNumber="AN-2612-0042" blockedReason={null} initialState={null} />)

    fireEvent.click(screen.getByRole('button', { name: /print at the bar/i }))

    expect(await screen.findByText('Waiting for the till')).toBeTruthy()
    expect(requestVoucherPrint).toHaveBeenCalledWith({ number: 'AN-2612-0042' })
    expect((screen.getByRole('button', { name: /print at the bar/i }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('words a printed request with the time and date', () => {
    render(
      <PrintAtBarCard voucherNumber="AN-2612-0042" blockedReason={null} initialState={{ state: 'printed', at: '2026-12-15T14:32:00.000Z' }} />
    )
    expect(screen.getByTestId('print-state').textContent).toBe('Printed at 14:32 on 15 Dec 2026')
    expect((screen.getByRole('button', { name: /print at the bar/i }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('words a request that did not print with its reason, and lets staff try again', () => {
    render(
      <PrintAtBarCard
        voucherNumber="AN-2612-0042"
        blockedReason={null}
        initialState={{ state: 'not_printed', reason: 'No answer from the till', at: null }}
      />
    )
    expect(screen.getByTestId('print-state').textContent).toBe('No answer from the till')
    expect((screen.getByRole('button', { name: /print at the bar/i }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows the refusal when the request cannot be made', async () => {
    requestVoucherPrint.mockResolvedValue({ error: 'A print request for this voucher is already waiting for the till.' })
    render(<PrintAtBarCard voucherNumber="AN-2612-0042" blockedReason={null} initialState={null} />)
    fireEvent.click(screen.getByRole('button', { name: /print at the bar/i }))
    expect(await screen.findByText(/already waiting for the till/)).toBeTruthy()
    await waitFor(() => expect(getVoucherPrintState).not.toHaveBeenCalled())
  })
})
