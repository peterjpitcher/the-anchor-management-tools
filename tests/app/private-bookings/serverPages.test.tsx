import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'

/**
 * The private booking server pages: the detail page reads everything it can at once and does not
 * repeat its permission check, and the new and edit pages check the right permission on the
 * server before the form is sent.
 */

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`)
  }),
  notFound: vi.fn(() => {
    throw new Error('NOT_FOUND')
  }),
  moduleActions: vi.fn(),
  getPrivateBooking: vi.fn(),
  getBookingById: vi.fn(),
  getBookingByIdForEdit: vi.fn(),
  paymentHistory: vi.fn(),
  depositRefunds: vi.fn(),
  canInvoice: vi.fn(),
  loadReadiness: vi.fn(),
  buildReadiness: vi.fn(),
  nextStep: vi.fn(),
  evaluateConfirmation: vi.fn(),
  hireNight: vi.fn(),
  kitchen: vi.fn(),
}))

vi.mock('next/navigation', () => ({ redirect: mocks.redirect, notFound: mocks.notFound }))
vi.mock('@/app/actions/rbac', () => ({ getCurrentUserModuleActions: mocks.moduleActions }))
vi.mock('@/app/actions/privateBookingActions', () => ({ getPrivateBooking: mocks.getPrivateBooking }))
vi.mock('@/services/private-bookings', () => ({
  PrivateBookingService: {
    getBookingById: mocks.getBookingById,
    getBookingByIdForEdit: mocks.getBookingByIdForEdit,
  },
  getBookingPaymentHistory: mocks.paymentHistory,
  getBookingDepositRefunds: mocks.depositRefunds,
}))
vi.mock('@/app/actions/privateBookingInvoice', () => ({ currentUserCanInvoicePrivateBookings: mocks.canInvoice }))
vi.mock('@/services/private-bookings/readiness', () => ({
  loadOneHireReadiness: mocks.loadReadiness,
  buildHireReadinessView: mocks.buildReadiness,
}))
vi.mock('@/services/private-bookings/next-step', () => ({ loadNextStepForBooking: mocks.nextStep }))
vi.mock('@/services/private-bookings/confirmation', () => ({ evaluateConfirmation: mocks.evaluateConfirmation }))
vi.mock('@/services/private-bookings/night-clashes', () => ({ loadHireNightView: mocks.hireNight }))
vi.mock('@/services/kitchen-load', () => ({ loadKitchenLoadFor: mocks.kitchen }))
vi.mock('@/app/(authenticated)/private-bookings/PrivateBookingDetailServer', () => ({ default: () => null }))
vi.mock('@/app/(authenticated)/private-bookings/new/NewPrivateBookingForm', () => ({ NewPrivateBookingForm: () => null }))
vi.mock('@/app/(authenticated)/private-bookings/[id]/edit/EditPrivateBookingForm', () => ({ EditPrivateBookingForm: () => null }))

import PrivateBookingDetailPage from '@/app/(authenticated)/private-bookings/[id]/page'
import NewPrivateBookingPage from '@/app/(authenticated)/private-bookings/new/page'
import EditPrivateBookingPage from '@/app/(authenticated)/private-bookings/[id]/edit/page'

type Props = Record<string, unknown>
const propsOf = (element: unknown): Props => (element as ReactElement<Props>).props

const booking = {
  id: 'booking-1',
  status: 'confirmed',
  event_date: '2027-03-20',
  date_tbd: false,
  deposit_amount: 250,
  deposit_paid_date: '2026-10-01T10:00:00Z',
  kitchen_covers: 40,
  kitchen_food_time: '19:00:00',
  items: [],
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.moduleActions.mockResolvedValue({ success: true, actions: ['view', 'edit', 'view_pricing'] })
  mocks.getBookingById.mockResolvedValue(booking)
  mocks.paymentHistory.mockResolvedValue([])
  mocks.depositRefunds.mockResolvedValue([])
  mocks.canInvoice.mockResolvedValue(false)
  mocks.loadReadiness.mockResolvedValue({ facts: { id: 'booking-1' }, rooms: [] })
  mocks.buildReadiness.mockReturnValue({ paidNotConfirmed: null })
  mocks.nextStep.mockResolvedValue({ key: 'none' })
  mocks.hireNight.mockResolvedValue({ clashes: [] })
  mocks.kitchen.mockResolvedValue({ covers: 12, foodTime: '19:00' })
})

const detailParams = (search: Record<string, string> = {}) => ({
  params: Promise.resolve({ id: 'booking-1' }),
  searchParams: Promise.resolve(search),
})

describe('private booking detail page', () => {
  it('reads the booking from the service without repeating the permission check', async () => {
    const element = await PrivateBookingDetailPage(detailParams())

    expect(mocks.getBookingById).toHaveBeenCalledWith('booking-1', { fullHistory: false })
    expect(mocks.getPrivateBooking).not.toHaveBeenCalled()
    expect(mocks.moduleActions).toHaveBeenCalledTimes(1)
    const props = propsOf(element)
    expect(props.booking).toBe(booking)
    expect(props.nextStep).toEqual({ key: 'none' })
    expect(props.kitchen).toEqual({ load: { covers: 12, foodTime: '19:00' }, covers: 40, foodTime: '19:00' })
    expect(props.initialError).toBeNull()
  })

  it('starts the reads that need only the booking id before the booking arrives', async () => {
    const pending = deferred<typeof booking>()
    mocks.getBookingById.mockReturnValue(pending.promise)

    const page = PrivateBookingDetailPage(detailParams())
    await vi.waitFor(() => expect(mocks.getBookingById).toHaveBeenCalled())

    expect(mocks.paymentHistory).toHaveBeenCalledWith('booking-1')
    expect(mocks.depositRefunds).toHaveBeenCalledWith('booking-1')
    expect(mocks.loadReadiness).toHaveBeenCalledWith('booking-1')
    expect(mocks.hireNight).toHaveBeenCalledWith('booking-1')
    expect(mocks.canInvoice).toHaveBeenCalled()

    pending.resolve(booking)
    expect(propsOf(await page).booking).toBe(booking)
  })

  it('asks for the full history when the page is opened with ?history=all', async () => {
    await PrivateBookingDetailPage(detailParams({ history: 'all' }))

    expect(mocks.getBookingById).toHaveBeenCalledWith('booking-1', { fullHistory: true })
  })

  it('falls back to the action, and its own check, when the permissions could not be read', async () => {
    mocks.moduleActions.mockResolvedValue({ error: 'Database unavailable' })
    mocks.getPrivateBooking.mockResolvedValue({ data: booking })

    const element = await PrivateBookingDetailPage(detailParams())

    expect(mocks.getPrivateBooking).toHaveBeenCalledWith('booking-1')
    expect(mocks.getBookingById).not.toHaveBeenCalled()
    expect(String(propsOf(element).initialError)).toContain('could not verify your access')
  })

  it('shows no booking when the payments could not be read, rather than a deposit that looks held', async () => {
    mocks.paymentHistory.mockRejectedValue(new Error('timeout'))

    const element = await PrivateBookingDetailPage(detailParams())

    expect(propsOf(element).booking).toBeNull()
    expect(String(propsOf(element).initialError)).toContain('Payment history could not be loaded')
  })

  it('says the night could not be checked when that read fails, and still shows the booking', async () => {
    mocks.hireNight.mockRejectedValue(new Error('timeout'))

    const props = propsOf(await PrivateBookingDetailPage(detailParams()))

    expect(props.booking).toBe(booking)
    expect(props.hireNight).toBeNull()
    expect(props.hireNightError).toBe(true)
  })

  it('without view_pricing, reads no payments or refunds and strips the money from the booking', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['view', 'edit'] })

    const props = propsOf(await PrivateBookingDetailPage(detailParams()))

    expect(mocks.paymentHistory).not.toHaveBeenCalled()
    expect(mocks.depositRefunds).not.toHaveBeenCalled()
    expect(props.paymentHistory).toEqual([])
    expect(props.depositRefunds).toEqual([])
    expect(props.booking).toMatchObject({ id: 'booking-1', pricing_hidden: true, deposit_amount: 0 })
    expect((props.permissions as Props).canViewPricing).toBe(false)
  })

  it('keeps audit_trail_has_more when it strips the money', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['view'] })
    mocks.getBookingById.mockResolvedValue({
      ...booking,
      audit_trail_has_more: true,
      audit_trail: [{ id: 'a1', action: 'updated', field_name: 'deposit_amount', old_value: '250', new_value: '100' }],
    })

    const props = propsOf(await PrivateBookingDetailPage(detailParams()))

    expect(props.booking).toMatchObject({
      pricing_hidden: true,
      audit_trail_has_more: true,
      audit_trail: [{ id: 'a1', field_name: 'deposit_amount', old_value: undefined, new_value: undefined }],
    })
  })

  it('sends staff without view to the unauthorised page', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: [] })

    await expect(PrivateBookingDetailPage(detailParams())).rejects.toThrow('REDIRECT:/unauthorized')
    expect(mocks.getBookingById).not.toHaveBeenCalled()
  })

  it('shows not found for a booking that does not exist', async () => {
    mocks.getBookingById.mockRejectedValue(new Error('Booking not found'))

    await expect(PrivateBookingDetailPage(detailParams())).rejects.toThrow('NOT_FOUND')
  })
})

describe('new private booking page', () => {
  it('sends someone signed out to the login page', async () => {
    mocks.moduleActions.mockResolvedValue({ error: 'Not authenticated' })
    await expect(NewPrivateBookingPage()).rejects.toThrow('REDIRECT:/login')
  })

  it('sends staff without create back to the list', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['view', 'edit'] })
    await expect(NewPrivateBookingPage()).rejects.toThrow('REDIRECT:/private-bookings')
  })

  it('renders the form for staff with create or manage', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['create'] })
    await expect(NewPrivateBookingPage()).resolves.toBeTruthy()
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['manage'] })
    await expect(NewPrivateBookingPage()).resolves.toBeTruthy()
  })
})

describe('edit private booking page', () => {
  const editParams = { params: Promise.resolve({ id: 'booking-1' }) }

  it('needs edit, not just view', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['view'] })

    await expect(EditPrivateBookingPage(editParams)).rejects.toThrow('REDIRECT:/unauthorized')
    expect(mocks.getBookingByIdForEdit).not.toHaveBeenCalled()
  })

  it('loads the booking on the server and hands it to the form', async () => {
    const draft = { ...booking, status: 'draft' }
    mocks.getBookingByIdForEdit.mockResolvedValue(draft)

    const props = propsOf(await EditPrivateBookingPage(editParams))

    expect(mocks.getBookingByIdForEdit).toHaveBeenCalledWith('booking-1')
    expect(props).toMatchObject({ bookingId: 'booking-1', initialBooking: draft, loadError: null })
  })

  it('without view_pricing, sends the form no money and tells it to leave the money fields out', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['view', 'edit'] })
    mocks.getBookingByIdForEdit.mockResolvedValue({ ...booking, status: 'draft', bar_tab_limit: 500 })

    const props = propsOf(await EditPrivateBookingPage(editParams))

    expect(props.canViewPricing).toBe(false)
    expect(props.initialBooking).toMatchObject({ pricing_hidden: true, deposit_amount: 0 })
    expect((props.initialBooking as Props).bar_tab_limit).toBeUndefined()
  })

  it('with view_pricing, hands the form the booking as loaded', async () => {
    const draft = { ...booking, status: 'draft' }
    mocks.getBookingByIdForEdit.mockResolvedValue(draft)

    const props = propsOf(await EditPrivateBookingPage(editParams))

    expect(props.canViewPricing).toBe(true)
    expect(props.initialBooking).toBe(draft)
  })

  it('accepts manage in place of edit', async () => {
    mocks.moduleActions.mockResolvedValue({ success: true, actions: ['manage'] })
    mocks.getBookingByIdForEdit.mockResolvedValue({ ...booking, status: 'draft' })

    await expect(EditPrivateBookingPage(editParams)).resolves.toBeTruthy()
  })

  it('sends a completed booking back to its page', async () => {
    mocks.getBookingByIdForEdit.mockResolvedValue({ ...booking, status: 'completed' })

    await expect(EditPrivateBookingPage(editParams)).rejects.toThrow('REDIRECT:/private-bookings/booking-1')
  })

  it('shows the error in the page when the booking is missing', async () => {
    mocks.getBookingByIdForEdit.mockRejectedValue(new Error('Booking not found'))

    const props = propsOf(await EditPrivateBookingPage(editParams))

    expect(props).toMatchObject({ initialBooking: null, loadError: 'Booking not found' })
  })
})
