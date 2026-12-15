// The voucher type rules form (A14): chosen from the till's own product list, fails closed when the
// list cannot be read. Products and categories are made up.
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { push, refresh, updateVoucherTypeTillRules } = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  updateVoucherTypeTillRules: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh }),
  usePathname: () => '/vouchers/types/test_type/rules',
}))
vi.mock('@/app/actions/vouchers', () => ({ updateVoucherTypeTillRules }))

import { TillRulesForm } from '@/app/(authenticated)/vouchers/types/[id]/rules/TillRulesForm'
import { TILL_PRODUCT_LIST_UNREADABLE } from '@/lib/vouchers/till-rules'

const PIE = '11111111-1111-4111-8111-111111111111'
const SOUP = '22222222-2222-4222-8222-222222222222'
const GONE = '33333333-3333-4333-8333-333333333333'
const TONIC = '44444444-4444-4444-8444-444444444444'

const catalogue = {
  categories: [
    { code: 'starters', name: 'Starters' },
    { code: 'mains', name: 'Mains' },
    { code: 'gin', name: 'Gin' },
  ],
  products: [
    { id: PIE, name: 'Made-up Pie', category_code: 'mains', is_present: true },
    { id: SOUP, name: 'Made-up Soup', category_code: 'starters', is_present: true },
    { id: GONE, name: 'Made-up Stew', category_code: 'mains', is_present: false },
    { id: TONIC, name: 'Made-up Tonic', category_code: 'starters', is_present: true },
  ],
}

const type = { id: 'test_type', displayTitle: 'Test voucher', rules: null }

beforeEach(() => {
  push.mockReset()
  refresh.mockReset()
  updateVoucherTypeTillRules.mockReset()
})

describe('TillRulesForm', () => {
  it('fails closed when the till list cannot be read: says so and cannot save', () => {
    render(<TillRulesForm type={type} catalogue={null} />)

    expect(screen.getByText(TILL_PRODUCT_LIST_UNREADABLE)).toBeTruthy()
    const save = screen.getByRole('button', { name: /save rules/i }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(updateVoucherTypeTillRules).not.toHaveBeenCalled()
  })

  it('lists categories and products from the till, hiding a product the till no longer sells', () => {
    render(<TillRulesForm type={type} catalogue={catalogue} />)

    expect(screen.getByLabelText('Mains')).toBeTruthy()
    expect(screen.getByLabelText('Made-up Pie')).toBeTruthy()
    expect(screen.queryByLabelText(/Made-up Stew/)).toBeNull()
  })

  it('shows a chosen product the till no longer sells, marked', () => {
    render(<TillRulesForm type={{ ...type, rules: { productIds: [GONE], categoryCodes: [], weekdays: [], timeFrom: null, timeTo: null, text: 'x' } }} catalogue={catalogue} />)
    expect(screen.getByLabelText('Made-up Stew (no longer sold)')).toBeTruthy()
  })

  it('narrows the products by the search box', () => {
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'soup' } })
    expect(screen.queryByLabelText('Made-up Pie')).toBeNull()
    expect(screen.getByLabelText('Made-up Soup')).toBeTruthy()
  })

  it('previews the rules in words as they are chosen', () => {
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    expect(screen.getByTestId('rules-preview').textContent).toBe('No till rules. Only the printed terms apply.')

    fireEvent.click(screen.getByLabelText('Mains'))
    fireEvent.click(screen.getByLabelText('Friday'))
    expect(screen.getByTestId('rules-preview').textContent).toBe('Only on: Mains. Friday, any time.')
  })

  it('saves what was chosen and goes back to the types page', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ success: true, data: { text: 'x' } })
    render(<TillRulesForm type={type} catalogue={catalogue} />)

    fireEvent.click(screen.getByLabelText('Made-up Pie'))
    fireEvent.click(screen.getByLabelText('Monday'))
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '12:00' } })
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '15:00' } })
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))

    await waitFor(() => expect(push).toHaveBeenCalledWith('/vouchers/types'))
    expect(updateVoucherTypeTillRules).toHaveBeenCalledWith({
      typeId: 'test_type',
      rules: { productIds: [PIE], categoryCodes: [], weekdays: [1], timeFrom: '12:00', timeTo: '15:00' },
      offer: null,
      rulesPrinted: true,
    })
  })

  it('does not save a time window with only one end', async () => {
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '12:00' } })
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))

    expect(await screen.findByText('Give both ends of the time window, or neither.')).toBeTruthy()
    expect(updateVoucherTypeTillRules).not.toHaveBeenCalled()
  })

  it('shows the error and stays when the save is refused', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ error: TILL_PRODUCT_LIST_UNREADABLE })
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.click(screen.getByLabelText('Mains'))
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))

    expect(await screen.findByText('Could not save the rules')).toBeTruthy()
    expect(push).not.toHaveBeenCalled()
  })

  it('offers the three choices, with its value as printed chosen for a type with no offer', () => {
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    expect((screen.getByLabelText('Its value, as printed') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Free items') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('A percentage') as HTMLInputElement).checked).toBe(false)
    expect(screen.queryByLabelText('How many items are free')).toBeNull()
    expect(screen.getByTestId('offer-preview').textContent).toBe('It takes off its value, as printed.')
  })

  it('saves free items, with the count', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ success: true, data: { text: null } })
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.click(screen.getByLabelText('Free items'))
    fireEvent.change(screen.getByLabelText('How many items are free'), { target: { value: '2' } })
    expect(screen.getByTestId('offer-preview').textContent).toBe('2 items free')
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))

    await waitFor(() => expect(push).toHaveBeenCalledWith('/vouchers/types'))
    expect(updateVoucherTypeTillRules).toHaveBeenCalledWith(
      expect.objectContaining({ offer: { kind: 'free', percent: null, maxItems: 2, extra: null } })
    )
  })

  it('saves free items with a free mixer: the categories it goes with and the mixer products', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ success: true, data: { text: null } })
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.click(screen.getByLabelText('Free items'))
    expect(screen.queryByLabelText('Search mixers')).toBeNull()
    fireEvent.click(screen.getByLabelText('A mixer comes free too'))

    const categories = within(screen.getByRole('group', { name: 'Mixer goes with these categories' }))
    fireEvent.click(categories.getByLabelText('Gin'))
    const mixers = within(screen.getByRole('group', { name: 'Mixer products' }))
    fireEvent.change(mixers.getByLabelText('Search mixers'), { target: { value: 'tonic' } })
    expect(mixers.queryByLabelText('Made-up Pie')).toBeNull()
    fireEvent.click(mixers.getByLabelText('Made-up Tonic'))
    expect(screen.getByTestId('offer-preview').textContent).toBe('1 item free, with a mixer')
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))

    await waitFor(() => expect(push).toHaveBeenCalled())
    expect(updateVoucherTypeTillRules).toHaveBeenCalledWith(
      expect.objectContaining({
        offer: { kind: 'free', percent: null, maxItems: 1, extra: { withCategoryCodes: ['gin'], productIds: [TONIC] } },
      })
    )
  })

  it('will not save a free mixer with no categories or no products, and says so', async () => {
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.click(screen.getByLabelText('Free items'))
    fireEvent.click(screen.getByLabelText('A mixer comes free too'))
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))
    expect(await screen.findByText(/choose the categories it goes with and the mixer products/)).toBeTruthy()
    expect(updateVoucherTypeTillRules).not.toHaveBeenCalled()
  })

  it('saves a percentage with a limit, and with no limit when the box is empty', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ success: true, data: { text: null } })
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.click(screen.getByLabelText('A percentage'))
    fireEvent.change(screen.getByLabelText('Percentage off'), { target: { value: '20' } })
    expect(screen.getByTestId('offer-preview').textContent).toBe('20% off')
    fireEvent.change(screen.getByLabelText('The most items'), { target: { value: '6' } })
    expect(screen.getByTestId('offer-preview').textContent).toBe('20% off up to 6 items')
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))

    await waitFor(() => expect(push).toHaveBeenCalled())
    expect(updateVoucherTypeTillRules).toHaveBeenLastCalledWith(
      expect.objectContaining({ offer: { kind: 'percent', percent: 20, maxItems: 6, extra: null } })
    )
  })

  it('sends no limit for a percentage when the most items is left empty', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ success: true, data: { text: null } })
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    fireEvent.click(screen.getByLabelText('A percentage'))
    fireEvent.change(screen.getByLabelText('Percentage off'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))
    await waitFor(() => expect(push).toHaveBeenCalled())
    expect(updateVoucherTypeTillRules).toHaveBeenCalledWith(
      expect.objectContaining({ offer: { kind: 'percent', percent: 50, maxItems: null, extra: null } })
    )
  })

  it.each([
    ['a percentage with no number', () => fireEvent.click(screen.getByLabelText('A percentage')), /Give the percentage/],
    [
      'a percentage over 100',
      () => {
        fireEvent.click(screen.getByLabelText('A percentage'))
        fireEvent.change(screen.getByLabelText('Percentage off'), { target: { value: '150' } })
      },
      /Give the percentage/,
    ],
    [
      'free items of 0',
      () => {
        fireEvent.click(screen.getByLabelText('Free items'))
        fireEvent.change(screen.getByLabelText('How many items are free'), { target: { value: '0' } })
      },
      /how many items are free/,
    ],
  ])('does not save %s', async (_name, arrange, message) => {
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    arrange()
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))
    expect(await screen.findByText(message)).toBeTruthy()
    expect(updateVoucherTypeTillRules).not.toHaveBeenCalled()
  })

  it('opens a type with an offer as it is stored, and saving untouched sends the same offer back', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ success: true, data: { text: null } })
    const offer = { kind: 'free' as const, percent: null, maxItems: 1, extra: { withCategoryCodes: ['gin'], productIds: [TONIC] } }
    render(<TillRulesForm type={{ ...type, offer, rulesPrinted: false }} catalogue={catalogue} />)

    expect((screen.getByLabelText('Free items') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('A mixer comes free too') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Print these rules on the card and in the email') as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))

    await waitFor(() => expect(push).toHaveBeenCalled())
    expect(updateVoucherTypeTillRules).toHaveBeenCalledWith(expect.objectContaining({ offer, rulesPrinted: false }))
  })

  it('saves the print setting as chosen', async () => {
    updateVoucherTypeTillRules.mockResolvedValue({ success: true, data: { text: null } })
    render(<TillRulesForm type={type} catalogue={catalogue} />)
    const printed = screen.getByLabelText('Print these rules on the card and in the email') as HTMLInputElement
    expect(printed.checked).toBe(true)
    fireEvent.click(printed)
    fireEvent.click(screen.getByRole('button', { name: /save rules/i }))
    await waitFor(() => expect(push).toHaveBeenCalled())
    expect(updateVoucherTypeTillRules).toHaveBeenCalledWith(expect.objectContaining({ rulesPrinted: false }))
  })

  it('with the till list unreadable the offer choices cannot be saved either', () => {
    render(<TillRulesForm type={type} catalogue={null} />)
    expect((screen.getByLabelText('Free items') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /save rules/i }) as HTMLButtonElement).disabled).toBe(true)
  })
})
