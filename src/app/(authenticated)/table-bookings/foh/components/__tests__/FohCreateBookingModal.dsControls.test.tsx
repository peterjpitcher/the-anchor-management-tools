// The create dialog's ticks and choices moved from raw inputs to DS Checkbox and Radio (review 19
// December 2026). Written against the HEAD version first and run on both: each control is found by
// its label, starts as the form says, and hands the same change to the form.

import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { FohCreateBookingModal, type CreateForm } from '../FohCreateBookingModal'
import type { FohEventOption } from '../../types'

const FORM: CreateForm = {
  booking_date: '2026-12-05',
  event_id: '',
  phone: '',
  email: '',
  customer_name: '',
  first_name: '',
  last_name: '',
  time: '13:00',
  party_size: '20',
  purpose: 'food',
  seating_preference: 'seated',
  sunday_deposit_method: 'payment_link',
  notes: '',
  allergies: '',
  waive_deposit: false,
  is_venue_event: false,
  bypass_pacing: false,
  high_chair_count: '0',
  outside_seating: false,
  requires_accessible_table: false,
}

const COMMUNAL: FohEventOption = {
  id: 'event-1', name: 'Quiz', date: '2026-12-05', time: '19:00', start_datetime: null, end_datetime: null,
  payment_mode: 'cash_only', price_per_seat: 0, capacity: 60, seated_capacity: 40, standing_capacity: 20,
  seats_remaining: 60, seated_remaining: 10, standing_remaining: 0, total_remaining: 10, is_full: false,
  booking_mode: 'communal', booking_questions: [], guest_details_required: false,
}

function renderModal(form: CreateForm, options: { selectedEventOption?: FohEventOption; canEdit?: boolean } = {}) {
  // The change is applied the moment it is handed over, as React's state hook does inside the event.
  const changes: CreateForm[] = []
  const onSetCreateForm = vi.fn((updater: (current: CreateForm) => CreateForm) => { changes.push(updater(form)) })
  render(
    <FohCreateBookingModal
      open
      createMode="booking"
      createForm={form}
      canWaiveDeposit
      canEdit={options.canEdit ?? true}
      walkInTargetTable={null}
      submittingBooking={false}
      customerQuery=""
      completedCustomerSearchQuery=""
      customerResults={[]}
      selectedCustomer={null}
      searchingCustomers={false}
      eventOptions={options.selectedEventOption ? [options.selectedEventOption] : []}
      loadingEventOptions={false}
      eventOptionsError={null}
      selectedEventOption={options.selectedEventOption ?? null}
      overlappingEventForTable={null}
      tableEventPromptAcknowledgedEventId={null}
      walkInPurposeAutoSelectionEnabled={false}
      formRequiresDeposit
      seasonalPeriod={null}
      seasonalAnswer={null}
      onSetSeasonalAnswer={vi.fn()}
      errorMessage={null}
      onClose={vi.fn()}
      onSubmit={vi.fn()}
      onSetCreateForm={onSetCreateForm}
      onSetCustomerQuery={vi.fn()}
      onSelectCustomer={vi.fn()}
      onClearCustomer={vi.fn()}
      onSetTableEventPromptAcknowledgedEventId={vi.fn()}
      onSetWalkInPurposeAutoSelectionEnabled={vi.fn()}
      onSetErrorMessage={vi.fn()}
    />
  )
  const lastChange = (_from: CreateForm) => changes.at(-1)
  return { onSetCreateForm, lastChange }
}

describe('the create dialog ticks', () => {
  it('Pub Event ticks on and clears a waived deposit', () => {
    const form = { ...FORM, waive_deposit: true }
    const { lastChange } = renderModal(form)
    const tick = screen.getByLabelText(/Pub Event/) as HTMLInputElement
    expect(tick.type).toBe('checkbox')
    expect(tick.checked).toBe(false)

    fireEvent.click(tick)

    expect(lastChange(form)).toMatchObject({ is_venue_event: true, waive_deposit: false })
  })

  it('Waive deposit ticks on and off', () => {
    const { lastChange } = renderModal(FORM)
    const tick = screen.getByLabelText('Waive deposit for this booking') as HTMLInputElement
    expect(tick.checked).toBe(false)

    fireEvent.click(tick)

    expect(lastChange(FORM)).toMatchObject({ waive_deposit: true })
  })

  it('shows a ticked box as ticked', () => {
    renderModal({ ...FORM, waive_deposit: true, bypass_pacing: true })
    expect((screen.getByLabelText('Waive deposit for this booking') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Override kitchen pacing (this window is at capacity)') as HTMLInputElement).checked).toBe(true)
  })

  it('Override kitchen pacing ticks on', () => {
    const { lastChange } = renderModal(FORM)
    fireEvent.click(screen.getByLabelText('Override kitchen pacing (this window is at capacity)'))
    expect(lastChange(FORM)).toMatchObject({ bypass_pacing: true })
  })
})

describe('the create dialog choices', () => {
  it('chooses how the deposit is taken', () => {
    const { lastChange } = renderModal(FORM)
    const link = screen.getByLabelText('Send payment link by text') as HTMLInputElement
    const cash = screen.getByLabelText('Cash taken and put in till') as HTMLInputElement
    expect(link.type).toBe('radio')
    expect(link.checked).toBe(true)
    expect(cash.checked).toBe(false)

    fireEvent.click(cash)

    expect(lastChange(FORM)).toMatchObject({ sunday_deposit_method: 'cash' })
  })

  it('chooses seated or standing on a communal event, with a sold-out kind disabled', () => {
    const form: CreateForm = { ...FORM, purpose: 'event', event_id: 'event-1', party_size: '2' }
    renderModal(form, { selectedEventOption: COMMUNAL })
    const seated = screen.getByLabelText('Seated') as HTMLInputElement
    const standing = screen.getByLabelText('Standing') as HTMLInputElement
    expect(seated.checked).toBe(true)
    expect(seated.disabled).toBe(false)
    expect(standing.disabled).toBe(true)
  })
})
