// The voucher type rules form (A14): chosen from the till's own product list, fails closed when the
// list cannot be read. Products and categories are made up.
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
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

const catalogue = {
  categories: [
    { code: 'starters', name: 'Starters' },
    { code: 'mains', name: 'Mains' },
  ],
  products: [
    { id: PIE, name: 'Made-up Pie', category_code: 'mains', is_present: true },
    { id: SOUP, name: 'Made-up Soup', category_code: 'starters', is_present: true },
    { id: GONE, name: 'Made-up Stew', category_code: 'mains', is_present: false },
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
})
