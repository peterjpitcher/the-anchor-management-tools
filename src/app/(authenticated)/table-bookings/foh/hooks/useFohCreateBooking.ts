'use client'

import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import type {
  FohCreateMode,
  FohCustomerSearchResult,
  FohEventOption,
  FohScheduleResponse,
  TimelineRange,
  WalkInTargetTable,
} from '../types'
import type { CreateForm } from '../components/FohCreateBookingModal'
import {
  DEFAULT_COUNTRY_CODE,
  getLondonDateKey,
  getTableWindowMs,
  mapFohBlockedReason,
  mapFohEventBlockedReason,
  postBookingAction,
  resolveWalkInDefaults,
  splitName,
  suggestWalkInTime,
} from '../utils'
import type { FohCreateBookingResponse, FohCreateEventBookingResponse } from '../types'
import { requiresDeposit as requiresDepositForParty } from '@/lib/table-bookings/deposit'
import { isChristmasPurpose } from '@/lib/table-bookings/christmas'
import { parseAllergyList } from '@/lib/table-bookings/allergy-words'
import { fohEventBookingExtras } from '../event-guest-details'
import {
  FOH_CLIENT_OUTDATED_CODE,
  getFohBookingClientHeaders,
  type FohBookingCustomerMode,
} from '@/lib/foh/booking-client-contract'
import { WALK_IN_TODAY_ONLY_MESSAGE } from '@/lib/foh/walk-in'
import { FOH_TABLES_UNJOINED_WARNING } from '@/lib/foh/availability-query'

/**
 * The seasonal period covering the chosen booking date, as the staff route
 * reports it. No deposit block: staff price the deposit through the existing
 * FOH controls, and a second quote here would be a second opinion about money.
 */
export type FohBookingPeriod = {
  id: string
  code: string
  period_kind: string
  name: string
  guest_question: string
  guest_blurb: string | null
  requires_preorder: boolean
  /** Days before the date that pre-orders close, at noon London. Null from an older API. */
  preorder_cutoff_days?: number | null
  min_party_size: number | null
  max_party_size: number | null
  bookable: boolean
  not_bookable_reason: string | null
  not_bookable_message: string | null
}

/**
 * Keyed to the period AND the date it was given for, so changing either forgets
 * it rather than carrying an answer staff gave about a different occasion.
 */
type FohPeriodAnswer = { periodId: string; date: string; accepted: boolean }

export type UseFohCreateBookingReturn = {
  isCreateModalOpen: boolean
  createMode: FohCreateMode
  createForm: CreateForm
  walkInTargetTable: WalkInTargetTable | null
  submittingBooking: boolean
  searchingCustomers: boolean
  customerQuery: string
  completedCustomerSearchQuery: string
  customerResults: FohCustomerSearchResult[]
  selectedCustomer: FohCustomerSearchResult | null
  eventOptions: FohEventOption[]
  loadingEventOptions: boolean
  eventOptionsError: string | null
  walkInPurposeAutoSelectionEnabled: boolean
  tableEventPromptAcknowledgedEventId: string | null
  // Computed
  selectedEventOption: FohEventOption | null
  overlappingEventForTable: FohEventOption | null
  formRequiresDeposit: boolean
  /** The non-Christmas seasonal period covering the chosen date, if any. */
  seasonalPeriod: FohBookingPeriod | null
  /** The Christmas period's pre-order cutoff in days for the chosen date, or null (BK-150). */
  christmasPreorderCutoffDays: number | null
  /** Null until staff answer, and again whenever the period or date changes. */
  seasonalAnswer: boolean | null
  setSeasonalAnswer: (accepted: boolean) => void
  // Actions
  setCreateForm: (updater: (current: CreateForm) => CreateForm) => void
  setCustomerQuery: (query: string) => void
  setSelectedCustomer: (customer: FohCustomerSearchResult | null) => void
  setCustomerResults: (results: FohCustomerSearchResult[]) => void
  setTableEventPromptAcknowledgedEventId: (id: string | null) => void
  setWalkInPurposeAutoSelectionEnabled: (enabled: boolean) => void
  openCreateModal: (options?: {
    mode?: FohCreateMode; laneTableId?: string; laneTableName?: string; suggestedTime?: string
    prefill?: Partial<Pick<CreateForm, 'booking_date' | 'purpose' | 'event_id'>>
  }) => void
  closeCreateModal: () => void
  handleCreateBooking: (event: FormEvent<HTMLFormElement>) => void
}

/**
 * High chairs are granted by the database from what is free, so it can be fewer than asked
 * for. Staff need to hear that while the guest is still on the phone, not on arrival.
 */
export function describeHighChairs(requested: number, granted: number | null | undefined): string {
  if (requested <= 0) return ''
  const given = typeof granted === 'number' && Number.isFinite(granted) ? Math.max(0, Math.trunc(granted)) : null
  const chairs = (n: number) => `${n} high chair${n === 1 ? '' : 's'}`
  if (given === null || given >= requested) return ` ${chairs(given ?? requested)} reserved.`
  if (given === 0) return ` No high chairs were free at that time, so none are reserved.`
  return ` Only ${chairs(given)} free at that time, so ${given} reserved instead of ${requested}.`
}

export function useFohCreateBooking(input: {
  date: string
  clockNow: Date
  /**
   * The service date in force (resolveFohServiceDateNow): the night before, from midnight until
   * an after-midnight close. Walk-ins belong to it. Defaults to the calendar date.
   */
  serviceDateNow?: string
  canEdit: boolean
  schedule: FohScheduleResponse['data'] | null
  timeline: TimelineRange
  setErrorMessage: (msg: string | null) => void
  setStatusMessage: (msg: string | null) => void
  reloadSchedule: (opts?: { requestedDate?: string; surfaceError?: boolean }) => Promise<void>
}): UseFohCreateBookingReturn {
  const { date, clockNow, canEdit, schedule, timeline, setErrorMessage, setStatusMessage, reloadSchedule } = input
  const serviceDateNow = input.serviceDateNow || getLondonDateKey(clockNow) || date

  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false)
  const [createMode, setCreateMode] = useState<FohCreateMode>('booking')
  const [walkInTargetTable, setWalkInTargetTable] = useState<WalkInTargetTable | null>(null)
  const [submittingBooking, setSubmittingBooking] = useState(false)
  const [searchingCustomers, setSearchingCustomers] = useState(false)
  const [customerQuery, setCustomerQuery] = useState('')
  const [completedCustomerSearchQuery, setCompletedCustomerSearchQuery] = useState('')
  const [customerResults, setCustomerResults] = useState<FohCustomerSearchResult[]>([])
  const [selectedCustomer, setSelectedCustomer] = useState<FohCustomerSearchResult | null>(null)
  const [eventOptions, setEventOptions] = useState<FohEventOption[]>([])
  const [loadingEventOptions, setLoadingEventOptions] = useState(false)
  const [eventOptionsError, setEventOptionsError] = useState<string | null>(null)
  const [walkInPurposeAutoSelectionEnabled, setWalkInPurposeAutoSelectionEnabled] = useState(false)
  const [tableEventPromptAcknowledgedEventId, setTableEventPromptAcknowledgedEventId] = useState<string | null>(null)
  const [bookingPeriod, setBookingPeriod] = useState<FohBookingPeriod | null>(null)
  const [bookingPeriodAnswer, setBookingPeriodAnswer] = useState<FohPeriodAnswer | null>(null)

  const [createForm, setCreateForm] = useState<CreateForm>({
    booking_date: date,
    event_id: '',
    phone: '',
    email: '',
    customer_name: '',
    first_name: '',
    last_name: '',
    time: '19:00',
    party_size: '2',
    // `christmas` posts a Christmas table booking: 4 guests or more and a deposit every time, with
    // no courses: every guest's courses are chosen later on the food page (owner decision D1). The
    // rules are enforced in the database.
    purpose: 'food' as 'food' | 'drinks' | 'event' | 'christmas',
    seating_preference: 'seated',
    sunday_deposit_method: 'payment_link' as 'payment_link' | 'cash',
    notes: '',
    allergies: '',
    waive_deposit: false,
    is_venue_event: false,
    bypass_pacing: false,
    high_chair_count: '0',
    outside_seating: false,
    requires_accessible_table: false
  })

  // --- Customer search ---
  useEffect(() => {
    setCompletedCustomerSearchQuery('')
    if (selectedCustomer) { setCustomerResults([]); return }
    const query = customerQuery.trim()
    if (query.length < 2) { setCustomerResults([]); return }
    let cancelled = false
    const timeoutId = window.setTimeout(async () => {
      setSearchingCustomers(true)
      try {
        const params = new URLSearchParams({ q: query, default_country_code: DEFAULT_COUNTRY_CODE })
        const response = await fetch(`/api/foh/customers/search?${params.toString()}`, { cache: 'no-store' })
        const payload = await response.json().catch(() => null)
        if (!response.ok) throw new Error((payload && payload.error) || 'Customer search failed')
        if (!cancelled) {
          setCustomerResults(Array.isArray(payload?.data) ? payload.data as FohCustomerSearchResult[] : [])
          setCompletedCustomerSearchQuery(query)
        }
      } catch {
        if (!cancelled) {
          setCustomerResults([])
          setCompletedCustomerSearchQuery('')
        }
      } finally {
        if (!cancelled) setSearchingCustomers(false)
      }
    }, 280)
    return () => { cancelled = true; window.clearTimeout(timeoutId) }
  }, [customerQuery, selectedCustomer])

  // --- Event options loader ---
  useEffect(() => {
    if (!isCreateModalOpen) return
    const bookingDate = createForm.booking_date
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) { setEventOptions([]); setEventOptionsError('Please choose a valid event date'); return }
    let cancelled = false
    const controller = new AbortController()
    const loadEvents = async () => {
      setLoadingEventOptions(true)
      setEventOptionsError(null)
      try {
        const params = new URLSearchParams({ date: bookingDate })
        const response = await fetch(`/api/foh/events?${params.toString()}`, { cache: 'no-store', signal: controller.signal })
        const payload = await response.json().catch(() => null)
        if (!response.ok || !payload?.success) throw new Error(payload?.error || 'Failed to load events')
        if (cancelled) return
        const rows = Array.isArray(payload?.data) ? (payload.data as FohEventOption[]) : []
        setEventOptions(rows)
        setCreateForm((current) => {
          if (current.purpose !== 'event') return current
          if (rows.some((item) => item.id === current.event_id)) return current
          return { ...current, event_id: rows.find((item) => !item.is_full)?.id || rows[0]?.id || '' }
        })
      } catch (error) {
        if (cancelled) return
        if (error instanceof DOMException && error.name === 'AbortError') return
        setEventOptions([])
        setEventOptionsError(error instanceof Error ? error.message : 'Failed to load events')
      } finally {
        if (!cancelled) setLoadingEventOptions(false)
      }
    }
    void loadEvents()
    return () => { cancelled = true; controller.abort() }
  }, [createForm.booking_date, createForm.purpose, isCreateModalOpen])

  // --- Seasonal period loader ---
  //
  // Staff could only ever create a seasonal booking through the `christmas`
  // purpose, so Mother's Day, Easter and Father's Day were unusable by staff
  // even once configured: the API accepted the period fields but no screen sent
  // them. This asks which period covers the chosen date so the modal can put the
  // same question to staff that the website puts to a guest.
  useEffect(() => {
    if (!isCreateModalOpen) {
      setBookingPeriod(null)
      return
    }
    const bookingDate = createForm.booking_date
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) {
      setBookingPeriod(null)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    void (async () => {
      try {
        const params = new URLSearchParams({ date: bookingDate })
        const response = await fetch(`/api/foh/periods?${params.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        const payload = await response.json().catch(() => null)
        if (cancelled) return
        // A lookup we could not make reads as "no period". A seasonal question
        // is worth money, but never at the price of blocking a booking staff are
        // taking with a guest stood in front of them.
        setBookingPeriod(response.ok && payload?.success ? payload.data?.period ?? null : null)
      } catch {
        if (!cancelled) setBookingPeriod(null)
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [createForm.booking_date, isCreateModalOpen])

  // --- Sync create form date with service date ---
  useEffect(() => {
    if (isCreateModalOpen) return
    setCreateForm((current) => ({ ...current, booking_date: date }))
  }, [date, isCreateModalOpen])

  // --- Overlapping event prompt acknowledgement guard ---
  const isChristmasBooking = isChristmasPurpose(createForm.purpose)

  /*
   * Which periods the modal asks about.
   *
   * Christmas already has a working path: the `christmas` purpose posts a
   * Christmas booking and the API treats that purpose as a yes to a
   * Christmas-kind period. Asking again would give staff two controls for one
   * decision and two ways to disagree, so Christmas is deliberately excluded
   * here and its existing path is left untouched.
   */
  const seasonalPeriod =
    bookingPeriod && bookingPeriod.period_kind !== 'christmas' && createForm.purpose !== 'event'
      ? bookingPeriod
      : null

  // The Christmas period's own pre-order cutoff, for the hint staff read (BK-150). Null when the
  // date has no Christmas period or the lookup failed; the hint then names no number.
  const christmasPreorderCutoffDays =
    bookingPeriod?.period_kind === 'christmas' && typeof bookingPeriod.preorder_cutoff_days === 'number'
      ? bookingPeriod.preorder_cutoff_days
      : null

  // Read back only while it still belongs to the period and date on screen.
  const seasonalAnswer =
    bookingPeriodAnswer &&
    seasonalPeriod &&
    bookingPeriodAnswer.periodId === seasonalPeriod.id &&
    bookingPeriodAnswer.date === createForm.booking_date
      ? bookingPeriodAnswer.accepted
      : null

  const setSeasonalAnswer = useCallback(
    (accepted: boolean) => {
      if (!seasonalPeriod) return
      setBookingPeriodAnswer({
        periodId: seasonalPeriod.id,
        date: createForm.booking_date,
        accepted,
      })
    },
    [seasonalPeriod, createForm.booking_date]
  )
  // A pub event never removes a Christmas deposit (D18, BK-106), so a tick left over from before
  // the purpose changed to Christmas counts for nothing.
  const isVenueEvent = createForm.is_venue_event && !isChristmasBooking
  const formRequiresDeposit =
    createMode !== 'management' && !isVenueEvent && createMode !== 'walk_in' &&
    requiresDepositForParty(Number(createForm.party_size) || 0, {
      depositWaived: createForm.waive_deposit === true,
      isChristmas: isChristmasBooking,
    })

  const selectedEventOption = useMemo(
    () => eventOptions.find((eo) => eo.id === createForm.event_id) || null,
    [createForm.event_id, eventOptions]
  )

  const overlappingEventForTable = useMemo(() => {
    if (createForm.purpose === 'event') return null
    const tablePurpose = createForm.purpose === 'drinks' ? 'drinks' : 'food'
    const tableWindow = getTableWindowMs({
      bookingDate: createForm.booking_date, bookingTime: createForm.time,
      purpose: tablePurpose, sundayLunch: false
    })
    if (!tableWindow) return null
    for (const eo of eventOptions) {
      if (eo.booking_mode === 'general') continue
      const eventStartMs = Date.parse(eo.start_datetime || '')
      const eventEndMs = Date.parse(eo.end_datetime || '')
      if (!Number.isFinite(eventStartMs) || !Number.isFinite(eventEndMs)) continue
      const eventPromptStartMs = eventStartMs - 15 * 60 * 1000
      if (tableWindow.startMs < eventEndMs && tableWindow.endMs > eventPromptStartMs) return eo
    }
    return null
  }, [createForm.booking_date, createForm.purpose, createForm.time, eventOptions])

  useEffect(() => {
    if (createForm.purpose !== 'event' || selectedEventOption?.booking_mode !== 'communal') return
    const seatedRemaining = selectedEventOption.seated_remaining ?? 0
    const standingRemaining = selectedEventOption.standing_remaining ?? 0
    if (createForm.seating_preference === 'seated' && seatedRemaining <= 0 && standingRemaining > 0) {
      setCreateForm((current) => ({ ...current, seating_preference: 'standing' }))
    }
  }, [createForm.purpose, createForm.seating_preference, selectedEventOption])

  useEffect(() => {
    if (!overlappingEventForTable) { setTableEventPromptAcknowledgedEventId(null); return }
    if (tableEventPromptAcknowledgedEventId && tableEventPromptAcknowledgedEventId !== overlappingEventForTable.id) {
      setTableEventPromptAcknowledgedEventId(null)
    }
  }, [overlappingEventForTable, tableEventPromptAcknowledgedEventId])

  // --- Walk-in defaults ---
  const resolveCurrentWalkInDefaults = useCallback(
    (serviceDateIso: string, now: Date) =>
      resolveWalkInDefaults({
        serviceDateIso, now,
        serviceWindow: schedule?.service_window,
        timelineStartMin: timeline.startMin, timelineEndMin: timeline.endMin,
        eventOptions,
        tradingDateIso: serviceDateNow
      }),
    [eventOptions, schedule?.service_window, timeline.endMin, timeline.startMin, serviceDateNow]
  )

  useEffect(() => {
    if (!isCreateModalOpen || createMode !== 'walk_in' || !walkInPurposeAutoSelectionEnabled) return
    setCreateForm((current) => {
      const defaults = resolveCurrentWalkInDefaults(current.booking_date, clockNow)
      const nextPurpose = defaults.purpose
      const nextEventId = nextPurpose === 'event' ? defaults.eventId : ''
      const nextTime = nextPurpose === 'event' ? current.time : defaults.time
      if (current.purpose === nextPurpose && current.event_id === nextEventId && current.time === nextTime) return current
      return { ...current, purpose: nextPurpose, event_id: nextEventId, time: nextTime, sunday_deposit_method: 'payment_link' }
    })
  }, [clockNow, createMode, isCreateModalOpen, resolveCurrentWalkInDefaults, walkInPurposeAutoSelectionEnabled])

  // --- Modal open/close ---
  function resetCreateModalState() {
    setCreateForm((current) => ({
      booking_date: date, event_id: '', phone: '', email: '', customer_name: '', first_name: '', last_name: '',
      // The party size never carries over from the booking before (owner decision, 22 November 2026).
      time: current.time || '19:00', party_size: '2', purpose: 'food',
      seating_preference: 'seated',
      sunday_deposit_method: 'payment_link',
      notes: '', allergies: '', waive_deposit: false, is_venue_event: false, bypass_pacing: false,
      high_chair_count: '0', outside_seating: false, requires_accessible_table: false,
      event_guest_rows: [],
      event_ticket_quantities: {}
    }))
    setCreateMode('booking'); setWalkInTargetTable(null); setCustomerQuery(''); setCustomerResults([])
    setSelectedCustomer(null); setEventOptions([]); setEventOptionsError(null)
    setWalkInPurposeAutoSelectionEnabled(false); setTableEventPromptAcknowledgedEventId(null)
  }

  function openCreateModal(options?: {
    mode?: FohCreateMode; laneTableId?: string; laneTableName?: string; suggestedTime?: string
    prefill?: Partial<Pick<CreateForm, 'booking_date' | 'purpose' | 'event_id'>>
  }) {
    const requestedMode = options?.mode || 'booking'
    const walkInMode = requestedMode === 'walk_in'
    // A walk-in is always the day being worked. A booking keeps the date being looked at, so
    // staff taking a booking for Saturday while looking at Saturday do not have to pick it again;
    // a day already gone falls back to today.
    const bookingDate = options?.prefill?.booking_date
      || (!walkInMode && date > serviceDateNow ? date : serviceDateNow)
    setErrorMessage(null); setStatusMessage(null); setCreateMode(requestedMode)
    setWalkInTargetTable(
      walkInMode && options?.laneTableId ? { id: options.laneTableId, name: options.laneTableName || 'selected table' } : null
    )
    const walkInDefaults = walkInMode ? resolveCurrentWalkInDefaults(bookingDate, clockNow) : null
    setCreateForm((current) => {
      const currentTablePurpose = current.purpose === 'event' ? 'food' : current.purpose
      const nextPurpose = walkInMode
        ? walkInDefaults?.purpose || 'food'
        : options?.prefill?.purpose || currentTablePurpose
      const nextTime = (() => {
        if (walkInMode) {
          return options?.suggestedTime || walkInDefaults?.time || current.time
        }

        if (options?.suggestedTime) {
          return options.suggestedTime
        }

        // Another day keeps the time already in the form: 'the next free minute' only means
        // something for the day being worked.
        if (nextPurpose === 'event' || options?.prefill?.booking_date || bookingDate !== serviceDateNow) {
          return current.time
        }

        return suggestWalkInTime({
          serviceDateIso: bookingDate,
          now: clockNow,
          serviceWindow: schedule?.service_window,
          timelineStartMin: timeline.startMin,
          timelineEndMin: timeline.endMin,
          purpose: nextPurpose === 'drinks' ? 'drinks' : 'food',
          tradingDateIso: serviceDateNow
        })
      })()

      return {
        ...current,
        booking_date: bookingDate,
        time: nextTime,
        party_size: '2',
        purpose: nextPurpose,
        event_id: walkInMode ? options?.prefill?.event_id ?? walkInDefaults?.eventId ?? '' : options?.prefill?.event_id ?? current.event_id,
        seating_preference: 'seated',
        sunday_deposit_method: walkInMode ? 'payment_link' : current.sunday_deposit_method,
        phone: walkInMode ? '' : current.phone, email: walkInMode ? '' : current.email, customer_name: walkInMode ? '' : current.customer_name,
        first_name: walkInMode ? '' : current.first_name, last_name: walkInMode ? '' : current.last_name,
        notes: walkInMode ? '' : current.notes, allergies: walkInMode ? '' : current.allergies,
        waive_deposit: false, is_venue_event: false, bypass_pacing: false,
        high_chair_count: '0', outside_seating: false, requires_accessible_table: false,
        marketing_texts_yes: false, event_guest_rows: [], event_ticket_quantities: {}
      }
    })
    if (walkInMode) {
      setCustomerQuery(''); setCustomerResults([]); setSelectedCustomer(null); setWalkInPurposeAutoSelectionEnabled(true)
    } else {
      setWalkInPurposeAutoSelectionEnabled(false)
    }
    setIsCreateModalOpen(true)
  }

  function closeCreateModal() { setIsCreateModalOpen(false); resetCreateModalState() }

  // --- Submit handler ---
  async function handleCreateBooking(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setErrorMessage(null); setStatusMessage(null)
    const isWalkIn = createMode === 'walk_in'
    const isManagement = createMode === 'management'
    const bookingDate = createForm.booking_date
    const isSameDayWalkIn = isWalkIn && bookingDate === serviceDateNow
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) { setErrorMessage('Please pick a valid booking date'); return }
    if (isWalkIn && !isSameDayWalkIn) { setErrorMessage(WALK_IN_TODAY_ONLY_MESSAGE); return }

    const effectiveBookingTime = isWalkIn
      ? suggestWalkInTime({ serviceDateIso: bookingDate, now: new Date(), serviceWindow: schedule?.service_window, timelineStartMin: timeline.startMin, timelineEndMin: timeline.endMin, purpose: createForm.purpose === 'drinks' ? 'drinks' : 'food', tradingDateIso: serviceDateNow })
      : createForm.time

    if (isWalkIn && createForm.time !== effectiveBookingTime) {
      setCreateForm((current) => ({ ...current, time: effectiveBookingTime }))
    }
    if (isManagement && !selectedCustomer) { setErrorMessage('Select a customer for management booking'); return }
    if (!isWalkIn && !isManagement && !selectedCustomer && !createForm.phone.trim()) { setErrorMessage('Select a customer or provide a phone number'); return }
    if (!isWalkIn && !isManagement && selectedCustomer && !selectedCustomer.mobile_e164 && !selectedCustomer.mobile_number && !createForm.phone.trim()) {
      setErrorMessage('Enter a phone number for the selected customer'); return
    }

    const walkInNameParts = splitName(createForm.customer_name)
    const firstName = createForm.first_name.trim() || (isWalkIn ? walkInNameParts.firstName : undefined)
    const lastName = createForm.last_name.trim() || (isWalkIn ? walkInNameParts.lastName : undefined)
    const customerMode: FohBookingCustomerMode = selectedCustomer
      ? 'selected'
      : createForm.phone.trim()
        ? 'phone'
        : 'anonymous'
    if (!isWalkIn && !isManagement && !selectedCustomer && !firstName) {
      setErrorMessage('Enter a first name for the new customer'); return
    }

    if (createForm.purpose === 'event') {
      if (!createForm.event_id) { setErrorMessage('Please select an event'); return }
      // BK-141 and BK-011: ticket types per seat and each ticket's guest details.
      const extras = fohEventBookingExtras({
        option: selectedEventOption,
        partySize: createForm.party_size,
        quantities: createForm.event_ticket_quantities,
        guestRows: createForm.event_guest_rows,
      })
      if (!extras.ok) { setErrorMessage(extras.error); return }
      const seats = extras.seats
      setSubmittingBooking(true)
      try {
        const response = await fetch('/api/foh/event-bookings', {
          method: 'POST', headers: getFohBookingClientHeaders(),
          body: JSON.stringify({
            customer_mode: customerMode,
            customer_id: selectedCustomer?.id || undefined, phone: createForm.phone.trim() || undefined,
            email: createForm.email.trim() || undefined,
            first_name: firstName, last_name: lastName, walk_in: isWalkIn || undefined,
            walk_in_guest_name: isWalkIn ? createForm.customer_name.trim() || undefined : undefined,
            default_country_code: DEFAULT_COUNTRY_CODE, event_id: createForm.event_id, seats,
            seating_preference:
              selectedEventOption?.booking_mode === 'communal'
                ? createForm.seating_preference
                : undefined,
            ticket_selections: extras.ticket_selections,
            attendees: extras.attendees,
            marketing_texts_yes: createForm.marketing_texts_yes === true || undefined
          })
        })
        const payload = (await response.json()) as FohCreateEventBookingResponse
        if (response.status === 409 && payload.code === FOH_CLIENT_OUTDATED_CODE) {
          window.location.reload()
          throw new Error(payload.error || 'The FOH screen was updated. Reloading now.')
        }
        if (!response.ok) throw new Error(payload.error || 'Failed to create event booking')
        if (!payload.success || !payload.data) throw new Error('Failed to create event booking')
        if (payload.data.state === 'blocked') { setErrorMessage(mapFohEventBlockedReason(payload.data.reason)); return }
        if (payload.data.state === 'full_with_waitlist_option') {
          const remainingText = typeof payload.data.seats_remaining === 'number' ? ` (${payload.data.seats_remaining} seats left)` : ''
          setErrorMessage(`This event is full for that seat request${remainingText}.`); return
        }
        // Written for someone standing at the bar with a guest in front of
        // them. The old version led with the raw booking UUID, which is not
        // something anybody reads out or checks, and phrased the outcome as
        // "was created and confirmed" when what the person needs to know is who
        // is in, for what, and where to sit them.
        let tableName = payload.data.table_name
        let walkInTableMoveText = ''
        if (isWalkIn && walkInTargetTable?.id && payload.data.table_booking_id) {
          try {
            await postBookingAction(`/api/foh/bookings/${payload.data.table_booking_id}/move-table`, { table_id: walkInTargetTable.id })
            tableName = walkInTargetTable.name
          } catch (moveError) {
            walkInTableMoveText = ` Could not put them on ${walkInTargetTable.name}: ${moveError instanceof Error ? moveError.message : 'the table assignment did not update'}.`
          }
        }

        const who = (firstName || selectedCustomer?.first_name || '').trim() || 'Guest'
        const seatWord = seats === 1 ? 'seat' : 'seats'
        const eventName = payload.data.event_name
        const forEvent = eventName ? ` for ${eventName}` : ''
        const tableSentence = tableName
          ? isSameDayWalkIn
            ? ` Sat on ${tableName}.`
            : ` They are on ${tableName}.`
          : ''

        const headline =
          payload.data.state === 'pending_payment'
            ? `${who} has ${seats} ${seatWord} held${forEvent}, waiting on payment.`
            : isSameDayWalkIn
              ? `${who} is in${forEvent} with ${seats} ${seatWord}.`
              : `${who} is booked in${forEvent} with ${seats} ${seatWord}.`

        const paymentLinkText = payload.data.next_step_url ? ` Payment link: ${payload.data.next_step_url}` : ''
        const manageLinkText = payload.data.manage_booking_url ? ` Manage link: ${payload.data.manage_booking_url}` : ''
        // A landline with no email, or a failed send: the guest has nothing in writing (BK-162).
        const notificationText = payload.data.notification_sent === false
          ? ' No confirmation reached the guest, so give them the details now.'
          : ''
        // BK-011: say plainly when guest details are still to follow, so staff can ask now or
        // point the guest at their booking link.
        const detailsText = payload.data.details_to_follow
          ? ' Some guest details are still to follow: the guest can add them from their booking link.'
          : ''
        // The booking is made. The refresh is best effort: if it fails the success still shows
        // and the "last updated" warning says the screen is behind.
        await reloadSchedule({ surfaceError: false }).catch(() => {})
        setStatusMessage(`${headline}${tableSentence}${walkInTableMoveText}${notificationText}${detailsText}${paymentLinkText}${manageLinkText}`)
        closeCreateModal()
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : 'Failed to create event booking')
      } finally { setSubmittingBooking(false) }
      return
    }

    const partySize = Number.parseInt(createForm.party_size, 10)
    if (!Number.isFinite(partySize) || partySize < 1) { setErrorMessage('Please enter a valid party size'); return }
    if (!isWalkIn && overlappingEventForTable && tableEventPromptAcknowledgedEventId !== overlappingEventForTable.id) {
      setErrorMessage('Please confirm whether this booking is for the overlapping event.'); return
    }
    // An unanswered live period must not be submitted, because saying nothing
    // would reach the server as though staff had declined it on the guest's
    // behalf, quietly booking the normal menu at normal terms.
    if (seasonalPeriod?.bookable && seasonalAnswer === null) {
      setErrorMessage(`Please answer: ${seasonalPeriod.guest_question}`)
      return
    }

    const requiresDepositValidation =
      (!isWalkIn && !isManagement && !isVenueEvent) &&
      requiresDepositForParty(partySize, {
        depositWaived: createForm.waive_deposit === true,
        isChristmas: isChristmasBooking,
      })
    if (requiresDepositValidation && !createForm.sunday_deposit_method) {
      setErrorMessage('Choose whether the deposit was taken in cash or should be sent by payment link.'); return
    }
    // No Christmas courses are sent (owner decision D1, 6 November 2026): the database starts every
    // guest on 0, "not chosen yet", and the courses are chosen on the food page or by staff on the
    // booking. The party can be bigger than the website's for staff (A3); the server checks the limit.
    const requestedHighChairs = Math.max(0, Math.min(2, Number.parseInt(createForm.high_chair_count, 10) || 0))
    setSubmittingBooking(true)
    try {
      const response = await fetch('/api/foh/bookings', {
        method: 'POST', headers: getFohBookingClientHeaders(),
        body: JSON.stringify({
          customer_mode: customerMode,
          customer_id: selectedCustomer?.id || undefined,
          phone: isManagement ? undefined : createForm.phone.trim() || undefined,
          email: isManagement ? undefined : createForm.email.trim() || undefined,
          first_name: isManagement ? undefined : firstName, last_name: isManagement ? undefined : lastName,
          walk_in: isWalkIn || undefined, walk_in_guest_name: isWalkIn ? createForm.customer_name.trim() || undefined : undefined,
          management_override: isManagement || undefined, default_country_code: DEFAULT_COUNTRY_CODE,
          date: bookingDate, time: effectiveBookingTime, party_size: partySize,
          purpose: isChristmasBooking ? 'christmas' : createForm.purpose === 'drinks' ? 'drinks' : 'food',
          notes: createForm.notes || undefined,
          // Its own field, so the allergy flag, the kitchen sheet and the FOH marker see it (BK-052).
          allergies: parseAllergyList(createForm.allergies).length > 0 ? parseAllergyList(createForm.allergies) : undefined,
          sunday_deposit_method: (!isWalkIn && !isManagement && !isVenueEvent && requiresDepositForParty(partySize, { depositWaived: createForm.waive_deposit === true, isChristmas: isChristmasBooking })) ? createForm.sunday_deposit_method : undefined,
          waive_deposit: createForm.waive_deposit || undefined, is_venue_event: isVenueEvent || undefined,
          bypass_pacing: createForm.bypass_pacing || undefined,
          high_chair_count: requestedHighChairs || undefined,
          outside_seating: createForm.outside_seating || undefined,
          // Indoor only: an outside booking holds no indoor table to make step-free.
          requires_accessible_table:
            (createMode === 'booking' && !createForm.outside_seating && createForm.requires_accessible_table) || undefined,
          marketing_texts_yes: (!isManagement && createForm.marketing_texts_yes === true) || undefined,
          // A walk-in started from a lane: the server seats it there in the same transaction when the
          // table is free and suitable, so the guest is never left on another table by a failed move.
          preferred_table_ids:
            isWalkIn && walkInTargetTable?.id && !createForm.outside_seating ? [walkInTargetTable.id] : undefined,
          // The seasonal answer, as an inseparable pair. `false` is a real
          // answer (the normal menu at normal terms), so this tests the type and
          // never the truthiness. Absent for Christmas, which travels as a
          // purpose, and absent when nobody was asked.
          ...(seasonalPeriod && typeof seasonalAnswer === 'boolean'
            ? { booking_period_id: seasonalPeriod.id, booking_period_answer: seasonalAnswer }
            : {})
        })
      })
      const payload = (await response.json()) as FohCreateBookingResponse
      if (response.status === 409 && payload.code === FOH_CLIENT_OUTDATED_CODE) {
        window.location.reload()
        throw new Error(payload.error || 'The FOH screen was updated. Reloading now.')
      }
      if (!response.ok) throw new Error(payload.error || 'Failed to create booking')
      if (!payload.success || !payload.data) throw new Error('Failed to create booking')
      if (payload.data.state === 'blocked') { setErrorMessage(mapFohBlockedReason(payload.data.blocked_reason, payload.data.reason)); return }
      const bookingRef = payload.data.booking_reference || payload.data.table_booking_id || 'booking'
      const outcome = payload.data.state === 'pending_payment' ? 'reserved and awaiting deposit payment' : isSameDayWalkIn ? 'created, confirmed and seated' : 'created and confirmed'
      let tableText = payload.data.table_name ? ` on ${payload.data.table_name}` : ''
      let walkInTableMoveText = ''
      // An outside booking holds no indoor table, so the lane it was started from does not apply
      // (the move route refuses outside bookings, which read as a failed move).
      // Seated on the lane by the create itself: nothing more to do.
      const preferredApplied = (payload.data as { preferred_tables_applied?: boolean }).preferred_tables_applied === true
      if (preferredApplied && walkInTargetTable) tableText = ` on ${walkInTargetTable.name}`
      if (isWalkIn && walkInTargetTable?.id && payload.data.table_booking_id && !payload.data.is_outside_seating && !preferredApplied) {
        // Not free or not suitable for the party as the booking function judges it: ask for the staff
        // move as before, which can still place it (and says so when it cannot).
        try {
          await postBookingAction(`/api/foh/bookings/${payload.data.table_booking_id}/move-table`, { table_id: walkInTargetTable.id })
          tableText = ` on ${walkInTargetTable.name}`
        } catch (moveError) {
          walkInTableMoveText = ` (created but not moved to ${walkInTargetTable.name}: ${moveError instanceof Error ? moveError.message : 'table assignment update failed'})`
        }
      }
      const paymentLinkText = payload.data.state === 'pending_payment' && payload.data.next_step_url ? ` Deposit link: ${payload.data.next_step_url}` : ''
      if (payload.data.is_outside_seating && !tableText) tableText = ' at an outside table'
      const highChairText = describeHighChairs(requestedHighChairs, payload.data.high_chairs_granted)
      // Best effort, as above: a booking that was made must never read as failed.
      await reloadSchedule({ surfaceError: false }).catch(() => {})
      const bookingLabel = isManagement ? 'Management booking' : isWalkIn ? 'Walk-in booking' : 'Table booking'
      // Only an older screen sends courses, so this is now only ever false for one of those.
      const coursesText = payload.data.christmas_courses_saved === false
        ? ' The Christmas courses did not save: set them on the booking.'
        : ''
      // A landline with no email, or a failed send: the guest has nothing in writing (BK-162).
      const notificationText = payload.data.notification_sent === false
        ? ' No confirmation reached the guest, so give them the details now.'
        : ''
      // The booking exists either way; an allergy that did not save must be said, not dropped.
      const allergiesText = payload.data.allergies_saved === false
        ? ' The allergies did not save: add them to the booking now.'
        : ''
      // A Christmas party of 27 or more sits on tables that are not joined (10 November 2026).
      const unjoinedText = payload.data.tables_unjoined === true ? ` ${FOH_TABLES_UNJOINED_WARNING}` : ''
      setStatusMessage(`${bookingLabel} ${bookingRef}${tableText}${walkInTableMoveText} was ${outcome}.${unjoinedText}${highChairText}${coursesText}${allergiesText}${notificationText}${paymentLinkText}`)
      closeCreateModal()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Failed to create booking')
    } finally { setSubmittingBooking(false) }
  }

  return {
    isCreateModalOpen, createMode, createForm, walkInTargetTable, submittingBooking,
    searchingCustomers, customerQuery, completedCustomerSearchQuery, customerResults, selectedCustomer,
    eventOptions, loadingEventOptions, eventOptionsError,
    walkInPurposeAutoSelectionEnabled, tableEventPromptAcknowledgedEventId,
    selectedEventOption,
    overlappingEventForTable, formRequiresDeposit,
    seasonalPeriod, seasonalAnswer, setSeasonalAnswer, christmasPreorderCutoffDays,
    setCreateForm, setCustomerQuery, setSelectedCustomer, setCustomerResults,
    setTableEventPromptAcknowledgedEventId,
    setWalkInPurposeAutoSelectionEnabled,
    openCreateModal, closeCreateModal, handleCreateBooking,
  }
}
