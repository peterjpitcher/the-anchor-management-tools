// The Create tab (A19): prize, customer, where won, use by, print at the bar. Names are made up.
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { push, createSlipVoucher, requestVoucherPrint, searchCustomersForVoucher, quickAddCustomerForVoucher } = vi.hoisted(() => ({
  push: vi.fn(),
  createSlipVoucher: vi.fn(),
  requestVoucherPrint: vi.fn(),
  searchCustomersForVoucher: vi.fn(),
  quickAddCustomerForVoucher: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/vouchers/create',
}))
vi.mock('@/app/actions/voucher-slips', () => ({ createSlipVoucher, requestVoucherPrint }))
vi.mock('@/app/actions/vouchers', () => ({ searchCustomersForVoucher, quickAddCustomerForVoucher }))

import { CreateSlipClient } from '@/app/(authenticated)/vouchers/create/CreateSlipClient'
import type { SlipCreateContext } from '@/app/actions/voucher-slips'

const CUSTOMER = '11111111-1111-4111-8111-111111111111'
const EVENT = '22222222-2222-4222-8222-222222222222'

const context: SlipCreateContext = {
  todayIso: '2026-12-15',
  types: [
    { id: 'food-10', displayTitle: '£10 food voucher', valuePence: 1000, printable: true, reason: null },
    { id: 'drinks-10', displayTitle: '£10 drinks voucher', valuePence: 1000, printable: false, reason: 'It has no words for the printed slip yet.' },
  ],
  events: [{ id: EVENT, name: 'Made-up Quiz', date: '2026-12-15', time: '19:30:00' }],
}

async function pickCustomer(): Promise<void> {
  searchCustomersForVoucher.mockResolvedValue({ success: true, data: [{ id: CUSTOMER, name: 'Sam Jones', mobile: '07700900123' }] })
  fireEvent.change(screen.getByLabelText('Search customers'), { target: { value: 'Sam' } })
  fireEvent.click(await screen.findByText('Sam Jones'))
}

beforeEach(() => {
  push.mockReset()
  createSlipVoucher.mockReset()
  requestVoucherPrint.mockReset()
  searchCustomersForVoucher.mockReset()
  quickAddCustomerForVoucher.mockReset()
})

describe('CreateSlipClient', () => {
  it('lists a type with no slip words as not available, with the reason, and cannot pick it', () => {
    render(<CreateSlipClient context={context} />)
    expect(screen.getByText(/Not available: It has no words for the printed slip yet\./)).toBeTruthy()
    expect((screen.getByLabelText('£10 drinks voucher') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('£10 food voucher') as HTMLInputElement).disabled).toBe(false)
  })

  it('starts on 30 days with Print at the bar ticked, and says when it prints', () => {
    render(<CreateSlipClient context={context} />)
    expect(screen.getByRole('button', { name: '30 days' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '60 days' }).getAttribute('aria-pressed')).toBe('false')
    expect((screen.getByLabelText('Print at the bar') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('Prints on the bar receipt printer within about a minute, if the till is on.')).toBeTruthy()
    expect(screen.getByText(/^Use by .*14 January 2027$/)).toBeTruthy()
  })

  it('cannot be submitted until a prize, a customer and where it was won are given', async () => {
    render(<CreateSlipClient context={context} />)
    const button = screen.getByRole('button', { name: /create and print/i }) as HTMLButtonElement
    expect(button.disabled).toBe(true)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    expect(button.disabled).toBe(true)
    await pickCustomer()
    expect(button.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Made-up Quiz/ }))
    expect(button.disabled).toBe(false)
  })

  it('creates the voucher with the chosen answers and goes to its page', async () => {
    createSlipVoucher.mockResolvedValue({ success: true, data: { voucherNumber: 'AN-2612-0042', printRequested: true } })
    render(<CreateSlipClient context={context} />)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    await pickCustomer()
    fireEvent.change(screen.getByLabelText('Won at (free text)'), { target: { value: 'Raffle' } })
    fireEvent.click(screen.getByRole('button', { name: '60 days' }))
    fireEvent.click(screen.getByRole('button', { name: /create and print/i }))

    await waitFor(() => expect(push).toHaveBeenCalledWith('/vouchers/AN-2612-0042'))
    expect(createSlipVoucher).toHaveBeenCalledWith({
      createKey: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      typeId: 'food-10',
      customerId: CUSTOMER,
      eventId: null,
      wonAtLabel: 'Raffle',
      days: 60,
      printAtBar: true,
    })
  })

  // Found in review, 16 December 2026: someone who can make vouchers but not manage them was sent to the
  // voucher's page, which needs manage, and so to /unauthorized.
  it('shows the made voucher here, and does not open its page, for someone who cannot manage vouchers', async () => {
    createSlipVoucher.mockResolvedValue({ success: true, data: { voucherNumber: 'AN-2612-0042', printRequested: true } })
    render(<CreateSlipClient context={context} canOpenVoucher={false} />)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    await pickCustomer()
    fireEvent.change(screen.getByLabelText('Won at (free text)'), { target: { value: 'Raffle' } })
    fireEvent.click(screen.getByRole('button', { name: /create and print/i }))

    expect(await screen.findByText('AN-2612-0042 made')).toBeTruthy()
    expect(screen.getByText(/^Sent to the bar printer/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Print at the bar' })).toBeNull()
    expect(push).not.toHaveBeenCalled()
  })

  it('lets someone who cannot manage vouchers ask the bar to print when the first request was not saved', async () => {
    createSlipVoucher.mockResolvedValue({
      success: true,
      data: { voucherNumber: 'AN-2612-0042', printRequested: false, printWarning: 'The voucher was made, but the request to print it could not be saved. Open it and press Print at the bar.' },
    })
    requestVoucherPrint.mockResolvedValue({ success: true, data: { requestId: 'req-1' } })
    render(<CreateSlipClient context={context} canOpenVoucher={false} />)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    await pickCustomer()
    fireEvent.change(screen.getByLabelText('Won at (free text)'), { target: { value: 'Raffle' } })
    fireEvent.click(screen.getByRole('button', { name: /create and print/i }))

    expect(await screen.findByText(/Press Print at the bar to try again\./)).toBeTruthy()
    expect(screen.queryByText(/Open it/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Print at the bar' }))

    await waitFor(() => expect(requestVoucherPrint).toHaveBeenCalledWith({ number: 'AN-2612-0042' }))
    expect(await screen.findByText(/^Sent to the bar printer/)).toBeTruthy()
    expect(push).not.toHaveBeenCalled()
  })

  it('makes the voucher without printing when Print at the bar is unticked', async () => {
    createSlipVoucher.mockResolvedValue({ success: true, data: { voucherNumber: 'AN-2612-0043', printRequested: false } })
    render(<CreateSlipClient context={context} />)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    await pickCustomer()
    fireEvent.click(screen.getByRole('button', { name: /Made-up Quiz/ }))
    fireEvent.click(screen.getByLabelText('Print at the bar'))
    fireEvent.click(screen.getByRole('button', { name: /create voucher/i }))

    await waitFor(() => expect(createSlipVoucher).toHaveBeenCalled())
    expect(createSlipVoucher.mock.calls[0][0]).toMatchObject({ eventId: EVENT, printAtBar: false })
  })

  it('shows the refusal and stays on the page when the voucher is not made', async () => {
    createSlipVoucher.mockResolvedValue({ error: 'That manager has approved 20 vouchers today, the most allowed. Ask another manager.' })
    render(<CreateSlipClient context={context} />)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    await pickCustomer()
    fireEvent.click(screen.getByRole('button', { name: /Made-up Quiz/ }))
    fireEvent.click(screen.getByRole('button', { name: /create and print/i }))

    expect(await screen.findByText(/most allowed/)).toBeTruthy()
    expect(push).not.toHaveBeenCalled()
  })

  it('makes only one voucher when the button is pressed twice quickly', async () => {
    let finish: (value: unknown) => void = () => undefined
    createSlipVoucher.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    render(<CreateSlipClient context={context} />)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    await pickCustomer()
    fireEvent.click(screen.getByRole('button', { name: /Made-up Quiz/ }))
    const button = screen.getByRole('button', { name: /create and print/i })
    fireEvent.click(button)
    fireEvent.click(button)

    expect(createSlipVoucher).toHaveBeenCalledTimes(1)
    finish({ success: true, data: { voucherNumber: 'AN-2612-0044', printRequested: true } })
    await waitFor(() => expect(push).toHaveBeenCalled())
  })

  it('sends the same key on a retry after a dropped connection, and says pressing again is safe', async () => {
    createSlipVoucher.mockRejectedValueOnce(new Error('network'))
    createSlipVoucher.mockResolvedValueOnce({ success: true, data: { voucherNumber: 'AN-2612-0045', printRequested: true } })
    render(<CreateSlipClient context={context} />)

    fireEvent.click(screen.getByLabelText('£10 food voucher'))
    await pickCustomer()
    fireEvent.click(screen.getByRole('button', { name: /Made-up Quiz/ }))
    fireEvent.click(screen.getByRole('button', { name: /create and print/i }))

    expect(await screen.findByText(/will not make a second voucher/)).toBeTruthy()
    expect(screen.queryByText(/All Vouchers/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /create and print/i }))
    await waitFor(() => expect(push).toHaveBeenCalledWith('/vouchers/AN-2612-0045'))

    expect(createSlipVoucher).toHaveBeenCalledTimes(2)
    const keys = createSlipVoucher.mock.calls.map((call) => call[0].createKey)
    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBe(keys[0])
  })

  it('adds a new customer with name and mobile and attaches them', async () => {
    quickAddCustomerForVoucher.mockResolvedValue({ success: true, data: { id: CUSTOMER, name: 'Pat New', existing: false } })
    render(<CreateSlipClient context={context} />)

    fireEvent.click(screen.getByRole('button', { name: /not on file/i }))
    fireEvent.change(screen.getByLabelText('New customer name'), { target: { value: 'Pat New' } })
    fireEvent.change(screen.getByLabelText('New customer mobile'), { target: { value: '07700900456' } })
    fireEvent.click(screen.getByRole('button', { name: /add and attach/i }))

    expect(await screen.findByText('Pat New')).toBeTruthy()
    expect(quickAddCustomerForVoucher).toHaveBeenCalledWith({ name: 'Pat New', mobile: '07700900456' })
  })
})
