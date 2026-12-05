import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

/**
 * The new private booking form opens with what an enquiry needs; everything else sits under
 * "More details". Collapsing hides fields and never unmounts them, so what the server receives for
 * a given set of entered values is the same as when every field was on show.
 */

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }))
const createPrivateBooking = vi.hoisted(() => vi.fn(async (_formData: FormData): Promise<Record<string, unknown>> => ({ error: 'stop' })))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/private-bookings/new',
}))
vi.mock('@/app/actions/privateBookingActions', () => ({ createPrivateBooking }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn(async () => true) }))
vi.mock('@/components/features/customers/CustomerSearchInput', () => ({ default: () => null }))

import NewPrivateBookingPage from '@/app/(authenticated)/private-bookings/new/page'

/** Every entry the form at HEAD (before this change) sent for the same short-list inputs below, captured by running it. */
const HEAD_PAYLOAD_FOR_SHORT_INPUTS: Array<[string, string]> = [
  ['accessibility_needs', ''], ['balance_due_date', ''], ['cleardown_time', ''], ['communication_preference', ''],
  ['contact_email', 'jane@example.com'], ['contact_phone', '07700900123'], ['contract_note', ''],
  ['customer_first_name', 'Jane'], ['customer_last_name', 'Smith'], ['customer_requests', ''],
  ['decorations_plan', ''], ['default_country_code', '44'], ['deposit_amount', '250'], ['deposit_due_date', ''],
  ['end_time', '23:00'], ['event_date', '2027-03-05'], ['event_type', 'Wedding'], ['guest_count', '40'],
  ['guest_count_adults', ''], ['guest_count_under_18', ''], ['internal_notes', ''], ['layout', ''],
  ['setup_date', ''], ['setup_time', ''], ['source', ''], ['special_requirements', ''], ['special_risk_notes', ''],
  ['start_time', '18:00'],
]

const HIDDEN_LABELS = [
  'Booking Source', 'End Time', 'Layout', 'Adults', 'Under 18s', 'Setup Date', 'Setup Time',
  'Deposit Amount (£)', 'Customer Requests', 'Internal Notes', 'Contract Note', 'Special Requirements', 'Accessibility Needs',
]

async function fillShortList(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/First Name/), 'Jane')
  await user.type(screen.getByLabelText('Last Name'), 'Smith')
  await user.type(screen.getByLabelText(/Phone Number/), '07700900123')
  await user.type(screen.getByLabelText('Email Address'), 'jane@example.com')
  fireEvent.change(screen.getByLabelText(/Event Date/), { target: { value: '2027-03-05' } })
  await user.type(screen.getByLabelText('Guest Count'), '40')
  await user.type(screen.getByLabelText('Event Type'), 'Wedding')
}

const sortedEntries = (formData: FormData): Array<[string, string]> =>
  (Array.from(formData.entries()) as Array<[string, string]>).sort((a, b) => a[0].localeCompare(b[0]))

describe('new private booking form: short list and More details', () => {
  beforeEach(() => {
    createPrivateBooking.mockClear()
    createPrivateBooking.mockImplementation(async () => ({ error: 'stop' }))
  })

  it('opens with the short list visible and everything else hidden', () => {
    render(<NewPrivateBookingPage />)

    for (const label of [/First Name/, 'Last Name', /Phone Number/, 'Email Address', /Event Date/, /Start Time/, 'Guest Count', 'Event Type']) {
      expect(screen.getByLabelText(label)).toBeVisible()
    }
    expect(screen.getByRole('checkbox', { name: /They said yes to texts/ })).toBeVisible()
    for (const label of HIDDEN_LABELS) {
      expect(screen.getByLabelText(label)).not.toBeVisible()
    }
    const toggle = screen.getByRole('button', { name: /More details/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveTextContent('times, room setup, notes and more')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    for (const label of HIDDEN_LABELS) {
      expect(screen.getByLabelText(label)).toBeVisible()
    }
  })

  it('sends exactly what the full form sent at HEAD when only the short list is filled', async () => {
    const user = userEvent.setup()
    render(<NewPrivateBookingPage />)
    await fillShortList(user)
    await user.click(screen.getByRole('button', { name: 'Create Booking' }))

    await waitFor(() => expect(createPrivateBooking).toHaveBeenCalledTimes(1))
    expect(sortedEntries(createPrivateBooking.mock.calls[0][0])).toEqual(HEAD_PAYLOAD_FOR_SHORT_INPUTS)
  })

  it('keeps values typed into More details when it is collapsed, and submits them', async () => {
    const user = userEvent.setup()
    render(<NewPrivateBookingPage />)
    const toggle = screen.getByRole('button', { name: /More details/ })

    await user.click(toggle)
    await user.type(screen.getByLabelText('Internal Notes'), 'Ring back Friday')
    await user.type(screen.getByLabelText('Setup Time'), '1500')
    await user.click(toggle)

    expect(screen.getByLabelText('Internal Notes')).not.toBeVisible()
    expect(screen.getByLabelText('Internal Notes')).toHaveValue('Ring back Friday')
    expect(toggle).toHaveTextContent('2 filled')

    await fillShortList(user)
    await user.click(screen.getByRole('button', { name: 'Create Booking' }))
    await waitFor(() => expect(createPrivateBooking).toHaveBeenCalledTimes(1))
    const sent = new Map(createPrivateBooking.mock.calls[0][0].entries() as Iterable<[string, string]>)
    expect(sent.get('internal_notes')).toBe('Ring back Friday')
    expect(sent.get('setup_time')).toBe('15:00')
    expect(sent.get('end_time')).toBe('23:00')
  })

  it('does not count a hidden field as filled until it differs from what it opened with', () => {
    render(<NewPrivateBookingPage />)
    expect(screen.getByRole('button', { name: /More details/ })).not.toHaveTextContent('filled')
  })

  it('opens the section and focuses the field when the server rejects a hidden field', async () => {
    createPrivateBooking.mockImplementation(async () => ({ error: 'Adult guest count cannot be negative' }))
    const user = userEvent.setup()
    render(<NewPrivateBookingPage />)
    await fillShortList(user)
    const toggle = screen.getByRole('button', { name: /More details/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await user.click(screen.getByRole('button', { name: 'Create Booking' }))

    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    expect(await screen.findByText('Adult guest count cannot be negative')).toBeVisible()
    await waitFor(() => expect(screen.getByLabelText('Adults')).toHaveFocus())
  })

  it('opens the section when a required field inside it is empty at submit', async () => {
    const user = userEvent.setup()
    render(<NewPrivateBookingPage />)
    const toggle = screen.getByRole('button', { name: /More details/ })

    // A reduced deposit makes its reason required; close the section again with the reason empty.
    await user.click(toggle)
    const deposit = screen.getByLabelText('Deposit Amount (£)')
    await user.clear(deposit)
    await user.type(deposit, '100')
    expect(await screen.findByLabelText(/Reason for reduced deposit/)).toBeRequired()
    await user.click(toggle)
    await fillShortList(user)

    await user.click(screen.getByRole('button', { name: 'Create Booking' }))

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText(/Reason for reduced deposit/)).toHaveFocus()
    expect(createPrivateBooking).not.toHaveBeenCalled()
  })

  it('keeps the first name and phone checks on the short list', async () => {
    render(<NewPrivateBookingPage />)
    expect(screen.getByLabelText(/First Name/)).toBeRequired()
    expect(screen.getByLabelText(/Phone Number/)).toBeRequired()
    expect(screen.getByLabelText(/Event Date/)).toBeRequired()
    expect(screen.getByLabelText(/Start Time/)).toBeRequired()
  })
})
