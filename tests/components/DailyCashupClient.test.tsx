import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { DailyClient } from '@/app/(authenticated)/cashing-up/daily/_components/DailyClient'

const routerPushMock = vi.hoisted(() => vi.fn())
const routerRefreshMock = vi.hoisted(() => vi.fn())
const upsertSessionActionMock = vi.hoisted(() => vi.fn())
const upsertAndSubmitSessionActionMock = vi.hoisted(() => vi.fn())
const approveSessionActionMock = vi.hoisted(() => vi.fn())
const deleteSessionActionMock = vi.hoisted(() => vi.fn())
const lockSessionActionMock = vi.hoisted(() => vi.fn())
const unlockSessionActionMock = vi.hoisted(() => vi.fn())
const setDailyTargetActionMock = vi.hoisted(() => vi.fn())
const takeOverTillCashupMock = vi.hoisted(() => vi.fn())
const getDailySummaryActionMock = vi.hoisted(() => vi.fn())
const getMissingCashupDatesActionMock = vi.hoisted(() => vi.fn())
const getCashupDayMoneyActionMock = vi.hoisted(() => vi.fn())
const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: routerPushMock,
    refresh: routerRefreshMock,
  }),
  usePathname: () => '/cashing-up/daily',
}))

vi.mock('@/app/actions/cashing-up', () => ({
  approveSessionAction: approveSessionActionMock,
  deleteSessionAction: deleteSessionActionMock,
  lockSessionAction: lockSessionActionMock,
  setDailyTargetAction: setDailyTargetActionMock,
  takeOverTillCashup: takeOverTillCashupMock,
  unlockSessionAction: unlockSessionActionMock,
  upsertSessionAction: upsertSessionActionMock,
  upsertAndSubmitSessionAction: upsertAndSubmitSessionActionMock,
}))

vi.mock('@/app/actions/daily-summary', () => ({
  getDailySummaryAction: getDailySummaryActionMock,
}))

vi.mock('@/app/actions/missing-cashups', () => ({
  getMissingCashupDatesAction: getMissingCashupDatesActionMock,
}))

vi.mock('@/app/actions/cashup-day-money', () => ({
  getCashupDayMoneyAction: getCashupDayMoneyActionMock,
}))

const NO_DAY_MONEY = {
  tableDeposits: { count: 0, amount: 0 },
  eventTickets: { count: 0, amount: 0 },
  privateHires: [],
  vouchersRedeemed: { count: 0, amount: 0 },
  total: 0,
}

vi.mock('@/ds/primitives/Toast', () => ({
  toast: toastMock,
}))

const baseProps = {
  siteId: 'site-1',
  siteName: 'The Anchor',
  sessionDate: '2026-05-24',
  dailySummary: null,
  dailyTarget: 0,
  weeklyData: [],
  existingSession: null,
  missingDates: ['2026-05-24', '2026-05-25'],
  initialEditMode: false,
}

const getInput = (container: HTMLElement, selector: string): HTMLInputElement => {
  const input = container.querySelector<HTMLInputElement>(selector)
  if (!input) throw new Error(`Missing input: ${selector}`)
  return input
}

describe('DailyClient', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDailySummaryActionMock.mockResolvedValue({ success: true, summary: null })
    getMissingCashupDatesActionMock.mockResolvedValue({ success: true, dates: [] })
    getCashupDayMoneyActionMock.mockResolvedValue({ success: true, data: NO_DAY_MONEY })
    upsertSessionActionMock.mockResolvedValue({ success: true, data: { id: 'session-1' } })
    upsertAndSubmitSessionActionMock.mockResolvedValue({ success: true, data: { id: 'session-1' } })
    approveSessionActionMock.mockResolvedValue({ success: true, data: { id: 'session-1', status: 'approved' } })
    deleteSessionActionMock.mockResolvedValue({ success: true, data: { id: 'session-1' } })
    lockSessionActionMock.mockResolvedValue({ success: true, data: { id: 'session-1', status: 'locked' } })
    unlockSessionActionMock.mockResolvedValue({ success: true, data: { id: 'session-1', status: 'approved' } })
    setDailyTargetActionMock.mockResolvedValue({ success: true })
  })

  it('hides number input steppers on the daily cash-up fields', () => {
    const { container } = render(<DailyClient {...baseProps} />)

    const numberInputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="number"]'))

    expect(numberInputs.length).toBeGreaterThan(0)
    numberInputs.forEach((input) => {
      expect(input.className).toContain('[appearance:textfield]')
      expect(input.className).toContain('[&::-webkit-inner-spin-button]:appearance-none')
    })
  })

  it('submits in one action and clears entered values after success', async () => {
    const { container } = render(<DailyClient {...baseProps} />)
    const cash50 = getInput(container, '#input-denom-50')
    const cashExpected = getInput(container, '#input-cash-expected')
    const cardTotal = getInput(container, '#input-card-total')
    const drinksSales = getInput(container, '#input-drinks-sales')
    const notes = getInput(container, '#input-notes')

    fireEvent.change(cash50, { target: { value: '50' } })
    fireEvent.change(cashExpected, { target: { value: '45' } })
    fireEvent.change(cardTotal, { target: { value: '10' } })
    fireEvent.change(drinksSales, { target: { value: '60' } })
    fireEvent.change(notes, { target: { value: 'All checked' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))

    await waitFor(() => {
      expect(upsertAndSubmitSessionActionMock).toHaveBeenCalledTimes(1)
    })

    expect(upsertSessionActionMock).not.toHaveBeenCalled()
    expect(upsertAndSubmitSessionActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        siteId: 'site-1',
        sessionDate: '2026-05-24',
        status: 'draft',
        notes: 'All checked',
        gapNote: 'All checked',
        cashCounts: [{ denomination: 50, totalAmount: 50 }],
        paymentBreakdowns: [
          { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 45, countedAmount: 50 },
          { paymentTypeCode: 'CARD', paymentTypeLabel: 'Card', expectedAmount: 10, countedAmount: 10 },
          { paymentTypeCode: 'STRIPE', paymentTypeLabel: 'Stripe', expectedAmount: 0, countedAmount: 0 },
        ],
        salesBreakdowns: [
          { salesCategory: 'drinks_sales', amount: 60 },
          { salesCategory: 'food_sales', amount: 0 },
          { salesCategory: 'other_sales', amount: 0 },
        ],
      }),
      undefined
    )

    await waitFor(() => {
      expect(cash50.value).toBe('')
      expect(cashExpected.value).toBe('')
      expect(cardTotal.value).toBe('')
      expect(notes.value).toBe('')
    })
    expect(routerPushMock).toHaveBeenCalledWith('/cashing-up/daily?date=2026-05-25&siteId=site-1')
  })

  it('colours the balance banner by the one cash variance map: short red, over amber, balanced green', () => {
    const { container } = render(<DailyClient {...baseProps} />)
    const cash50 = getInput(container, '#input-denom-50')
    const cashExpected = getInput(container, '#input-cash-expected')
    const banner = () => screen.getByText(/Cash variance: review before approving|Cash balanced/).closest('[role="alert"]') as HTMLElement

    fireEvent.change(cash50, { target: { value: '50' } })
    fireEvent.change(cashExpected, { target: { value: '60' } })
    expect(banner()).toHaveClass('bg-danger-soft')
    expect(within(banner()).getByText('£-10.00')).toHaveClass('text-danger-fg')

    fireEvent.change(cashExpected, { target: { value: '45' } })
    expect(banner()).toHaveClass('bg-warning-soft')
    expect(within(banner()).getByText('£5.00')).toHaveClass('text-warning-fg')

    fireEvent.change(cashExpected, { target: { value: '50' } })
    expect(banner()).toHaveClass('bg-success-soft')
    expect(banner()).toHaveTextContent('Cash balanced')
  })

  it('shows the server summary and swaps it when the date changes, without re-fetching it', async () => {
    const { rerender } = render(
      <DailyClient {...baseProps} dailySummary="Quiz night: 40 booked" />
    )

    expect(screen.getByText('Quiz night: 40 booked')).toBeInTheDocument()

    rerender(
      <DailyClient {...baseProps} sessionDate="2026-05-25" dailySummary="Sunday lunch: 12 tables" />
    )

    expect(await screen.findByText('Sunday lunch: 12 tables')).toBeInTheDocument()
    expect(screen.queryByText('Quiz night: 40 booked')).not.toBeInTheDocument()

    rerender(<DailyClient {...baseProps} sessionDate="2026-05-26" dailySummary={null} />)

    await waitFor(() => {
      expect(screen.queryByText('Sunday lunch: 12 tables')).not.toBeInTheDocument()
    })
    expect(screen.queryByText('Auto-detected events:')).not.toBeInTheDocument()
    expect(getDailySummaryActionMock).not.toHaveBeenCalled()
  })

  it('shows the missing-dates alert once the streamed list arrives', async () => {
    let resolveDates: (dates: string[]) => void = () => {}
    const datesPromise = new Promise<string[]>(resolve => {
      resolveDates = resolve
    })

    render(<DailyClient {...baseProps} missingDates={datesPromise} />)

    expect(screen.queryByText(/missing cashing up/)).not.toBeInTheDocument()

    resolveDates(['2026-05-22', '2026-05-23'])

    expect(await screen.findByText('2 missing cashing up entries')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Fri 22 May' })).toBeInTheDocument()
  })

  it('accepts a React Flight thenable whose then() returns nothing', async () => {
    // What the browser receives for a promise passed across the server boundary.
    const flightThenable = {
      then(onFulfilled: (dates: string[]) => void) {
        setTimeout(() => onFulfilled(['2026-05-22']), 0)
        return undefined
      },
    } as unknown as Promise<string[]>

    render(<DailyClient {...baseProps} missingDates={flightThenable} />)

    expect(await screen.findByText('1 missing cashing up entry')).toBeInTheDocument()
  })

  it('shows no missing-dates alert when the streamed list fails', async () => {
    render(<DailyClient {...baseProps} missingDates={Promise.reject(new Error('boom'))} />)

    await waitFor(() => {
      expect(screen.queryByText(/missing cashing up/)).not.toBeInTheDocument()
    })
  })

  it('clears stale values when moving to a different empty cash-up date', async () => {
    const { container, rerender } = render(<DailyClient {...baseProps} />)
    const cardTotal = getInput(container, '#input-card-total')

    fireEvent.change(cardTotal, { target: { value: '12.34' } })

    rerender(<DailyClient {...baseProps} sessionDate="2026-05-25" missingDates={[]} />)

    await waitFor(() => {
      expect(cardTotal.value).toBe('')
    })
  })

  it('shows payment breakdown totals in the week at a glance table', () => {
    render(
      <DailyClient
        {...baseProps}
        weeklyData={[
          {
            session_date: '2026-05-23',
            status: 'submitted',
            total_expected_amount: 1842.33,
            total_counted_amount: 1828.43,
            total_variance_amount: -13.9,
            cash_counted_amount: 154.2,
            non_cash_counted_amount: 1674.23,
          },
        ]}
      />
    )

    const saturdayRow = screen.getByText('Sat').closest('tr')
    expect(saturdayRow).not.toBeNull()
    const row = within(saturdayRow as HTMLTableRowElement)

    expect(row.getByText('£154.20')).toBeInTheDocument()
    expect(row.getByText('£1,674.23')).toBeInTheDocument()
    expect(row.getByText('£1,828.43')).toBeInTheDocument()
    expect(row.queryByText('£3,670.76')).not.toBeInTheDocument()
  })

  it('shows a failed week at a glance as a failure, not as a week with no takings', () => {
    render(<DailyClient {...baseProps} weeklyError="Database unavailable" />)

    const failure = screen.getByText('Database unavailable').closest('[role="alert"]')
    expect(failure).not.toBeNull()
    expect(within(failure as HTMLElement).getByText("Couldn't load this week")).toBeInTheDocument()
    expect(screen.queryByText('No takings for this week')).not.toBeInTheDocument()
  })

  it('wires approve action for submitted sessions', async () => {
    render(
      <DailyClient
        {...baseProps}
        existingSession={{
          id: 'session-1',
          status: 'submitted',
          site_id: 'site-1',
          session_date: '2026-05-24',
          notes: null,
          total_expected_amount: 0,
          total_counted_amount: 0,
          total_variance_amount: 0,
          prepared_by_user_id: 'user-1',
          approved_by_user_id: null,
          created_by_user_id: 'user-1',
          updated_by_user_id: 'user-1',
          created_at: '',
          updated_at: '',
          cashup_payment_breakdowns: [],
          cashup_cash_counts: [],
          cashup_sales_breakdowns: [],
        }}
      />
    )

    // Approve is a header action: PageLayout renders it in the desktop header and the phone nav row.
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0])

    await waitFor(() => {
      expect(approveSessionActionMock).toHaveBeenCalledWith('session-1')
    })
    expect(routerRefreshMock).toHaveBeenCalled()
  })

  it('saves the daily target', async () => {
    render(<DailyClient {...baseProps} dailyTarget={100} />)
    const targetInput = screen.getByLabelText('Target')

    fireEvent.change(targetInput, { target: { value: '125.50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Target' }))

    await waitFor(() => {
      expect(setDailyTargetActionMock).toHaveBeenCalledWith('site-1', '2026-05-24', 125.5)
    })
    expect(routerRefreshMock).toHaveBeenCalled()
  })

  it('confirms before deleting an unlocked session', async () => {
    render(
      <DailyClient
        {...baseProps}
        existingSession={{
          id: 'session-1',
          status: 'draft',
          site_id: 'site-1',
          session_date: '2026-05-24',
          notes: null,
          total_expected_amount: 0,
          total_counted_amount: 0,
          total_variance_amount: 0,
          prepared_by_user_id: 'user-1',
          approved_by_user_id: null,
          created_by_user_id: 'user-1',
          updated_by_user_id: 'user-1',
          created_at: '',
          updated_at: '',
          cashup_payment_breakdowns: [],
          cashup_cash_counts: [],
          cashup_sales_breakdowns: [],
        }}
      />
    )

    // Delete is a header action: PageLayout renders it in the desktop header and the phone nav row.
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    const deleteButtons = screen.getAllByRole('button', { name: 'Delete' })
    fireEvent.click(deleteButtons[deleteButtons.length - 1])

    await waitFor(() => {
      expect(deleteSessionActionMock).toHaveBeenCalledWith('session-1')
    })
    expect(routerRefreshMock).toHaveBeenCalled()
  })

  describe('sales and takings gap and Stripe (BK-119, D33)', () => {
    const session = (overrides: Record<string, unknown> = {}) => ({
      id: 'session-1',
      status: 'draft' as const,
      site_id: 'site-1',
      session_date: '2026-05-24',
      notes: null,
      total_expected_amount: 0,
      total_counted_amount: 0,
      total_variance_amount: 0,
      prepared_by_user_id: 'user-1',
      approved_by_user_id: null,
      created_by_user_id: 'user-1',
      updated_by_user_id: 'user-1',
      created_at: '',
      updated_at: '',
      cashup_payment_breakdowns: [],
      cashup_cash_counts: [],
      cashup_sales_breakdowns: [],
      ...overrides,
    })

    it('has no Stripe field on a new cash-up', () => {
      const { container } = render(<DailyClient {...baseProps} />)
      expect(container.querySelector('#input-stripe-total')).toBeNull()
      expect(screen.queryByText('Stripe')).not.toBeInTheDocument()
    })

    it('keeps a historic Stripe amount on the cash-up that holds one', async () => {
      const { container } = render(
        <DailyClient
          {...baseProps}
          existingSession={session({
            cashup_payment_breakdowns: [
              { id: 'p1', cashup_session_id: 'session-1', payment_type_code: 'STRIPE', payment_type_label: 'Stripe', expected_amount: 12.5, counted_amount: 12.5, variance_amount: 0 },
            ],
          })}
        />
      )
      expect(getInput(container, '#input-stripe-total').value).toBe('12.5')

      fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))

      await waitFor(() => expect(upsertSessionActionMock).toHaveBeenCalledTimes(1))
      expect(upsertSessionActionMock.mock.calls[0][0].paymentBreakdowns).toContainEqual(
        { paymentTypeCode: 'STRIPE', paymentTypeLabel: 'Stripe', expectedAmount: 12.5, countedAmount: 12.5 },
      )
    })

    it('will not submit a gap over £5 between till sales and takings without a note', async () => {
      const { container } = render(<DailyClient {...baseProps} />)
      fireEvent.change(getInput(container, '#input-card-total'), { target: { value: '100' } })
      fireEvent.change(getInput(container, '#input-drinks-sales'), { target: { value: '130' } })

      expect(screen.getAllByText('Till sales are £30.00 more than takings. Say why in the notes before submitting (any gap over £5.00).').length).toBeGreaterThan(0)

      fireEvent.click(screen.getByRole('button', { name: 'Submit' }))

      expect(toastMock.error).toHaveBeenCalledWith('Till sales are £30.00 more than takings. Say why in the notes before submitting (any gap over £5.00).')
      expect(upsertAndSubmitSessionActionMock).not.toHaveBeenCalled()

      fireEvent.change(getInput(container, '#input-notes'), { target: { value: 'Christening deposit paid by PayPal' } })
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }))

      await waitFor(() => expect(upsertAndSubmitSessionActionMock).toHaveBeenCalledTimes(1))
      expect(upsertAndSubmitSessionActionMock.mock.calls[0][0]).toMatchObject({ gapNote: 'Christening deposit paid by PayPal' })
    })

    it('shows what was paid outside the till for the day', async () => {
      getCashupDayMoneyActionMock.mockResolvedValue({
        success: true,
        data: {
          tableDeposits: { count: 2, amount: 320 },
          eventTickets: { count: 0, amount: 0 },
          privateHires: [{ id: 'pb-1', label: 'Christening', paidOutsideTill: 744.8 }],
          vouchersRedeemed: { count: 1, amount: 25 },
          total: 1089.8,
        },
      })
      render(<DailyClient {...baseProps} />)

      expect(await screen.findByText('Paid outside the till for this day')).toBeInTheDocument()
      expect(screen.getByText('Table deposits paid online (2 bookings)')).toBeInTheDocument()
      expect(screen.getByText('Private hire: Christening, paid online or by bank')).toBeInTheDocument()
      expect(screen.getByText('£1,089.80')).toBeInTheDocument()
      expect(getCashupDayMoneyActionMock).toHaveBeenCalledWith('2026-05-24')
    })
  })
  // A day the till (OJ-EPOS) sent: read-only here (spec part 2 section 15.9 item 3, slice A06).
  describe('a day sent by the till', () => {
    const tillSession = (overrides: Record<string, unknown> = {}) => ({
      id: 'session-1',
      status: 'submitted' as const,
      site_id: 'site-1',
      session_date: '2026-05-24',
      notes: 'Fixture note',
      total_expected_amount: 3276.6,
      total_counted_amount: 3275.1,
      total_variance_amount: -1.5,
      prepared_by_user_id: 'user-1',
      approved_by_user_id: null,
      created_by_user_id: 'user-1',
      updated_by_user_id: 'user-1',
      created_at: '',
      updated_at: '',
      source: 'oj_epos' as const,
      till_reference: 'c0de0000-0000-4000-8000-000000000006',
      till_close_no: 1,
      till_closed_by_employee_id: '5c1e0000-0000-4000-8000-000000000003',
      till_float_amount: 100,
      till_service_charge_amount: 0,
      voided_at: null,
      void_reason: null,
      cashup_payment_breakdowns: [
        { id: 'p1', cashup_session_id: 'session-1', payment_type_code: 'CASH', payment_type_label: 'Cash', expected_amount: 501.5, counted_amount: 500, variance_amount: -1.5 },
        { id: 'p2', cashup_session_id: 'session-1', payment_type_code: 'CARD', payment_type_label: 'Card', expected_amount: 2775.1, counted_amount: 2775.1, variance_amount: 0 },
      ],
      // The whole drawer: 600 in the denominations, of which 100 is the float.
      cashup_cash_counts: [
        { id: 'c1', cashup_session_id: 'session-1', denomination: 20, quantity: 12, total_amount: 240 },
        { id: 'c2', cashup_session_id: 'session-1', denomination: 10, quantity: 18, total_amount: 180 },
        { id: 'c3', cashup_session_id: 'session-1', denomination: 5, quantity: 36, total_amount: 180 },
      ],
      cashup_sales_breakdowns: [
        { id: 's1', cashup_session_id: 'session-1', sales_category: 'drinks_sales' as const, amount: 2339.6 },
        { id: 's2', cashup_session_id: 'session-1', sales_category: 'food_sales' as const, amount: 940 },
        { id: 's3', cashup_session_id: 'session-1', sales_category: 'other_sales' as const, amount: 17 },
      ],
      ...overrides,
    })

    const buttonNames = () => screen.queryAllByRole('button').map((button) => button.textContent?.trim() ?? '')

    it('shows "Sent by the till" with the reference, close number and float, and nothing typeable', () => {
      const { container } = render(<DailyClient {...baseProps} existingSession={tillSession()} />)

      const alert = screen.getByText('Sent by the till').closest('[role="alert"]') as HTMLElement
      expect(alert).toHaveTextContent('Till reference c0de0000-0000-4000-8000-000000000006, close 1.')
      expect(alert).toHaveTextContent('Float £100.00, not takings.')
      expect(alert).toHaveTextContent('To correct this day, take it over by hand.')
      expect(alert).not.toHaveTextContent('Service charge')

      const amountInputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[id^="input-"]'))
      expect(amountInputs.length).toBeGreaterThan(10)
      amountInputs.forEach((input) => expect(input).toBeDisabled())
    })

    it('has no Edit Takings, Save Draft, Submit or Delete, and keeps Approve and Void', () => {
      render(<DailyClient {...baseProps} existingSession={tillSession()} />)

      const names = buttonNames()
      for (const gone of ['Edit Takings', 'Save Draft', 'Submit', 'Delete']) expect(names).not.toContain(gone)
      expect(screen.getAllByRole('button', { name: 'Approve' }).length).toBeGreaterThan(0)
      expect(screen.getAllByRole('button', { name: 'Void' }).length).toBeGreaterThan(0)
    })

    it("shows the stored CASH counted figure, not the sum of the denominations", () => {
      render(<DailyClient {...baseProps} existingSession={tillSession()} />)

      expect(screen.getByText('Total counted:').nextElementSibling).toHaveTextContent('£500.00')
      expect(screen.getByText('Cash counted').parentElement).toHaveTextContent('£500.00')
      expect(screen.queryByText('£600.00')).not.toBeInTheDocument()
      // The denomination inputs still show what was counted, read-only.
      expect((document.querySelector('#input-denom-20') as HTMLInputElement).value).toBe('240')
    })

    it('shows a service charge above 0, kept apart from sales', () => {
      render(<DailyClient {...baseProps} existingSession={tillSession({ till_service_charge_amount: 45.05 })} />)
      expect(screen.getByText('Sent by the till').closest('[role="alert"]')).toHaveTextContent(
        'Service charge £45.05, kept apart from sales.'
      )
    })

    it('shows no service charge line when it is 0 or missing', () => {
      const { rerender } = render(<DailyClient {...baseProps} existingSession={tillSession({ till_service_charge_amount: 0 })} />)
      expect(screen.queryByText(/Service charge/)).not.toBeInTheDocument()
      rerender(<DailyClient {...baseProps} existingSession={tillSession({ till_service_charge_amount: null })} />)
      expect(screen.queryByText(/Service charge/)).not.toBeInTheDocument()
    })

    it('stays read-only when the page is opened with edit=1', () => {
      const { container } = render(<DailyClient {...baseProps} existingSession={tillSession()} initialEditMode />)

      expect(screen.getByText('Sent by the till')).toBeInTheDocument()
      container.querySelectorAll<HTMLInputElement>('input[id^="input-"]').forEach((input) => expect(input).toBeDisabled())
      for (const gone of ['Edit Takings', 'Save Draft', 'Submit']) expect(buttonNames()).not.toContain(gone)
    })

    it('stays read-only for a till-sent draft as well', () => {
      const { container } = render(<DailyClient {...baseProps} existingSession={tillSession({ status: 'draft' })} />)
      container.querySelectorAll<HTMLInputElement>('input[id^="input-"]').forEach((input) => expect(input).toBeDisabled())
      for (const gone of ['Edit Takings', 'Save Draft', 'Submit', 'Delete']) expect(buttonNames()).not.toContain(gone)
    })

    it('shows the voided notice and the till alert together for a voided till-sent day', () => {
      render(
        <DailyClient
          {...baseProps}
          existingSession={tillSession({ voided_at: '2026-05-25T09:00:00Z', void_reason: 'Counted twice' })}
        />
      )
      expect(screen.getByText(/This cash-up session has been voided/)).toBeInTheDocument()
      expect(screen.getByText('Sent by the till')).toBeInTheDocument()
      expect(buttonNames()).not.toContain('Approve')
    })

    it('leaves a hand-entered day as before: typeable, with Edit Takings, and the denominations summed', () => {
      const { container } = render(
        <DailyClient {...baseProps} existingSession={tillSession({ source: 'manual', till_reference: null, till_close_no: null, till_float_amount: null })} />
      )
      expect(screen.queryByText('Sent by the till')).not.toBeInTheDocument()
      // Past draft, so it is voided rather than deleted (only a draft is ever deleted).
      expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Void' }).length).toBeGreaterThan(0)
      expect(screen.getByRole('button', { name: 'Edit Takings' })).toBeInTheDocument()
      expect(screen.getByText('Total counted:').nextElementSibling).toHaveTextContent('£600.00')
      fireEvent.click(screen.getByRole('button', { name: 'Edit Takings' }))
      expect(getInput(container, '#input-denom-20')).not.toBeDisabled()
    })

    it('approves a till-sent day through approveSessionAction', async () => {
      render(<DailyClient {...baseProps} existingSession={tillSession()} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0])

      await waitFor(() => expect(approveSessionActionMock).toHaveBeenCalledWith('session-1'))
      expect(toastMock.success).toHaveBeenCalledWith('Session approved')
    })

    it('shows the error when approving a till-sent day fails', async () => {
      approveSessionActionMock.mockResolvedValue({ success: false, error: 'Session not found or not in submitted status' })
      render(<DailyClient {...baseProps} existingSession={tillSession()} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0])

      await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Session not found or not in submitted status'))
      expect(toastMock.success).not.toHaveBeenCalled()
    })

    it('shows Take over by hand on an unlocked till-sent day, not on a locked or hand-entered one', () => {
      const { unmount } = render(<DailyClient {...baseProps} existingSession={tillSession()} />)
      expect(buttonNames()).toContain('Take over by hand')
      unmount()

      const locked = render(<DailyClient {...baseProps} existingSession={tillSession({ status: 'locked' })} />)
      expect(buttonNames()).not.toContain('Take over by hand')
      locked.unmount()

      render(<DailyClient {...baseProps} existingSession={tillSession({ source: 'manual', till_reference: null, till_close_no: null, till_float_amount: null })} />)
      expect(buttonNames()).not.toContain('Take over by hand')
    })

    it('shows Take over by hand on a voided till-sent day', () => {
      render(<DailyClient {...baseProps} existingSession={tillSession({ voided_at: '2026-05-25T09:00:00Z', void_reason: 'Counted twice' })} />)
      expect(buttonNames()).toContain('Take over by hand')
    })

    it('needs a reason in the dialog before Take over can be pressed', () => {
      render(<DailyClient {...baseProps} existingSession={tillSession()} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Take over by hand' })[0])

      const dialog = screen.getByRole('dialog')
      expect(within(dialog).getByText('Take over this day by hand')).toBeInTheDocument()
      expect(dialog).toHaveTextContent("The till's figures are kept for the record.")
      expect(dialog).toHaveTextContent('If the till sends this day again, it will be refused and the duty manager alerted.')
      expect(dialog).not.toHaveTextContent('Taking it over un-voids it')
      const takeOver = within(dialog).getByRole('button', { name: 'Take over' })
      expect(takeOver).toBeDisabled()
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '   ' } })
      expect(takeOver).toBeDisabled()
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Counted wrongly' } })
      expect(takeOver).not.toBeDisabled()
    })

    it('calls takeOverTillCashup with the id and the reason, then thanks the manager and refreshes', async () => {
      takeOverTillCashupMock.mockResolvedValue({ success: true })
      render(<DailyClient {...baseProps} existingSession={tillSession()} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Take over by hand' })[0])
      const dialog = screen.getByRole('dialog')
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: ' Counted wrongly ' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Take over' }))

      await waitFor(() => expect(takeOverTillCashupMock).toHaveBeenCalledWith({ sessionId: 'session-1', reason: 'Counted wrongly' }))
      await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Day taken over by hand'))
      expect(routerRefreshMock).toHaveBeenCalled()
    })

    it('shows the error and keeps the dialog and the reason when taking over fails', async () => {
      takeOverTillCashupMock.mockResolvedValue({ success: false, error: 'This day changed while you were taking it over. Refresh the page and try again.' })
      render(<DailyClient {...baseProps} existingSession={tillSession()} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Take over by hand' })[0])
      const dialog = screen.getByRole('dialog')
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Counted wrongly' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Take over' }))

      expect(await within(dialog).findByText('This day changed while you were taking it over. Refresh the page and try again.')).toBeInTheDocument()
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect((within(dialog).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Counted wrongly')
      expect(toastMock.success).not.toHaveBeenCalled()
      expect(routerRefreshMock).not.toHaveBeenCalled()
    })

    it('shows the un-void sentence in the dialog on a voided till-sent day', () => {
      render(<DailyClient {...baseProps} existingSession={tillSession({ voided_at: '2026-05-25T09:00:00Z', void_reason: 'Counted twice' })} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Take over by hand' })[0])
      expect(screen.getByRole('dialog')).toHaveTextContent(
        "This day is voided. Taking it over un-voids it, so it counts in the totals again, with the till's figures until you change them."
      )
    })
  })

  // A16: a manager took a till-sent day over by hand. It is now an ordinary hand-entered day.
  describe('a day taken over by hand', () => {
    const takenOverSession = (overrides: Record<string, unknown> = {}) => ({
      id: 'session-1',
      status: 'draft' as const,
      site_id: 'site-1',
      session_date: '2026-05-24',
      notes: 'Fixture note',
      total_expected_amount: 3276.6,
      total_counted_amount: 3275.1,
      total_variance_amount: -1.5,
      prepared_by_user_id: 'user-1',
      approved_by_user_id: null,
      created_by_user_id: 'user-1',
      updated_by_user_id: 'user-2',
      created_at: '',
      updated_at: '',
      source: 'manual' as const,
      till_reference: 'c0de0000-0000-4000-8000-000000000006',
      till_close_no: 1,
      till_closed_by_employee_id: '5c1e0000-0000-4000-8000-000000000003',
      till_float_amount: 100,
      till_service_charge_amount: 0,
      till_taken_over_at: '2026-12-04T14:30:00Z',
      till_taken_over_by: 'user-2',
      till_takeover_reason: 'Counted wrongly at close',
      till_count_includes_float: true,
      till_snapshot: {
        taken_at_status: 'submitted' as const,
        notes: 'Fixture note',
        total_expected_amount: 3276.6,
        total_counted_amount: 3275.1,
        total_variance_amount: -1.5,
        approved_by_user_id: null,
        voided_at: null,
        voided_by: null,
        void_reason: null,
        payment_breakdowns: [
          { payment_type_code: 'CARD', payment_type_label: 'Card', expected_amount: 2775.1, counted_amount: 2775.1, variance_amount: 0 },
          { payment_type_code: 'CASH', payment_type_label: 'Cash', expected_amount: 501.5, counted_amount: 500, variance_amount: -1.5 },
        ],
        cash_counts: [],
        sales_breakdowns: [],
      },
      voided_at: null,
      void_reason: null,
      cashup_payment_breakdowns: [
        { id: 'p1', cashup_session_id: 'session-1', payment_type_code: 'CASH', payment_type_label: 'Cash', expected_amount: 501.5, counted_amount: 500, variance_amount: -1.5 },
        { id: 'p2', cashup_session_id: 'session-1', payment_type_code: 'CARD', payment_type_label: 'Card', expected_amount: 2775.1, counted_amount: 2775.1, variance_amount: 0 },
      ],
      cashup_cash_counts: [
        { id: 'c1', cashup_session_id: 'session-1', denomination: 20, quantity: 12, total_amount: 240 },
      ],
      cashup_sales_breakdowns: [
        { id: 's1', cashup_session_id: 'session-1', sales_category: 'drinks_sales' as const, amount: 2339.6 },
      ],
      ...overrides,
    })

    const buttonNames = () => screen.queryAllByRole('button').map((button) => button.textContent?.trim() ?? '')

    it('shows "Taken over from the till" with the reason, the till figures, the reference and the close number', () => {
      render(<DailyClient {...baseProps} existingSession={takenOverSession()} />)

      const alert = screen.getByText('Taken over from the till').closest('[role="alert"]') as HTMLElement
      expect(alert).toHaveTextContent('because: Counted wrongly at close.')
      // 14:30 UTC on 4 December is 14:30 in London (GMT).
      expect(alert).toHaveTextContent(/4 Dec 2026/)
      expect(alert).toHaveTextContent(/14:30/)
      expect(alert).toHaveTextContent(
        'The till sent: cash counted £500.00, card counted £2,775.10, till reference c0de0000-0000-4000-8000-000000000006, close 1.'
      )
      expect(screen.queryByText('Sent by the till')).not.toBeInTheDocument()
    })

    it('is editable, with Save Draft and Submit, and no Delete and no Take over by hand', () => {
      const { container } = render(<DailyClient {...baseProps} existingSession={takenOverSession()} />)

      const amountInputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[id^="input-"]'))
      expect(amountInputs.length).toBeGreaterThan(10)
      expect(getInput(container, '#input-denom-20')).not.toBeDisabled()
      const names = buttonNames()
      expect(names).toContain('Save Draft')
      expect(names).toContain('Submit')
      expect(names).toContain('Void')
      expect(names).not.toContain('Delete')
      expect(names).not.toContain('Take over by hand')
    })

    it('the first hand save keeps the cash counted as takings, without the till float', async () => {
      // Drawer 600.00 (the denominations the till sent), float 100.00, takings 500.00 (CASH counted).
      render(
        <DailyClient
          {...baseProps}
          existingSession={takenOverSession({
            cashup_cash_counts: [
              { id: 'c1', cashup_session_id: 'session-1', denomination: 50, quantity: 10, total_amount: 500 },
              { id: 'c2', cashup_session_id: 'session-1', denomination: 20, quantity: 5, total_amount: 100 },
            ],
          })}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))

      await waitFor(() => expect(upsertSessionActionMock).toHaveBeenCalledTimes(1))
      const dto = upsertSessionActionMock.mock.calls[0][0]
      // 50000 pence takings, written out in pounds; not 60000 (drawer including float).
      expect(dto.paymentBreakdowns).toContainEqual(
        { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 501.5, countedAmount: 500 },
      )
      expect(dto.cashCountIncludesFloat).toBe(true)
    })

    // LA18, A1: whether the count includes the float is stored on the row and shown plainly, and the
    // manager can say the count is cash only. The server works the cash figure out from that choice.
    const drawerOf600 = [
      { id: 'c1', cashup_session_id: 'session-1', denomination: 50, quantity: 10, total_amount: 500 },
      { id: 'c2', cashup_session_id: 'session-1', denomination: 20, quantity: 5, total_amount: 100 },
    ]

    it('says plainly that the count includes the float and takes it off the total', () => {
      render(<DailyClient {...baseProps} existingSession={takenOverSession({ cashup_cash_counts: drawerOf600 })} />)
      expect(screen.getByRole('checkbox', { name: 'My count includes the till float of £100.00' })).toBeChecked()
      expect(screen.getByText('Your count includes the till float of £100.00. The float is taken off to give the cash figure.')).toBeInTheDocument()
      expect(screen.getByText('Total counted:').parentElement).toHaveTextContent('£500.00')
    })

    it('a manager who counted cash only unticks the box, sees the count as the cash figure, and the save says so', async () => {
      // The review's case: the drawer held 600 with a 100 float; the manager enters 500 meaning cash only.
      render(
        <DailyClient
          {...baseProps}
          existingSession={takenOverSession({
            cashup_cash_counts: [{ id: 'c1', cashup_session_id: 'session-1', denomination: 50, quantity: 10, total_amount: 500 }],
          })}
        />
      )
      fireEvent.click(screen.getByRole('checkbox', { name: 'My count includes the till float of £100.00' }))
      expect(screen.getByText('Your count is cash only. Nothing is taken off.')).toBeInTheDocument()
      expect(screen.getByText('Total counted:').parentElement).toHaveTextContent('£500.00')

      fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
      await waitFor(() => expect(upsertSessionActionMock).toHaveBeenCalledTimes(1))
      const dto = upsertSessionActionMock.mock.calls[0][0]
      expect(dto.cashCountIncludesFloat).toBe(false)
      expect(dto.paymentBreakdowns).toContainEqual(
        { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 501.5, countedAmount: 500 },
      )
    })

    it('shows the box unticked when the row says the count is cash only', () => {
      render(<DailyClient {...baseProps} existingSession={takenOverSession({ till_count_includes_float: false })} />)
      expect(screen.getByRole('checkbox', { name: 'My count includes the till float of £100.00' })).not.toBeChecked()
      expect(screen.getByText('Your count is cash only. Nothing is taken off.')).toBeInTheDocument()
    })

    it('shows no float choice on an ordinary hand-entered day', () => {
      render(
        <DailyClient
          {...baseProps}
          existingSession={takenOverSession({ till_taken_over_at: null, till_taken_over_by: null, till_takeover_reason: null, till_snapshot: null, till_count_includes_float: null })}
        />
      )
      expect(screen.queryByRole('checkbox', { name: /till float/ })).not.toBeInTheDocument()
    })

    it('shows no taken-over notice on an ordinary hand-entered day', () => {
      render(
        <DailyClient
          {...baseProps}
          existingSession={takenOverSession({ till_taken_over_at: null, till_taken_over_by: null, till_takeover_reason: null, till_snapshot: null })}
        />
      )
      expect(screen.queryByText('Taken over from the till')).not.toBeInTheDocument()
      expect(buttonNames()).toContain('Delete')
    })
  })
})

