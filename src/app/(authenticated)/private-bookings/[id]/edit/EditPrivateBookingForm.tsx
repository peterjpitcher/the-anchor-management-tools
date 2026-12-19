'use client'

import { useRef, useState } from 'react'
import { HireDateHoursNotice } from '@/components/private-bookings/HireDateHoursNotice'
import { useRouter } from 'next/navigation'
import { useActionState } from 'react'
import { updatePrivateBooking } from '@/app/actions/privateBookingActions'
import type { PrivateBookingWithDetails } from '@/types/private-bookings'
import CustomerSearchInput from '@/components/features/customers/CustomerSearchInput'
import { EventDetailsRiskSection } from '@/components/private-bookings/EventDetailsRiskSection'
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardHeader,
  Checkbox,
  Field,
  FormFooter,
  Input,
  LinkButton,
  PageLayout,
  Select,
  Textarea,
  toast,
} from '@/ds'
import { formatDateFull } from '@/lib/dateUtils'
type FormState = { error: string } | { success: boolean } | null

const DATE_TBD_NOTE = 'Event date/time to be confirmed'
const DEFAULT_TBD_TIME = '12:00'

// No Cancelled here (BK-065): a cancellation goes through Change Status on the booking page, which
// works out the refund owed and shows the guest's message before anything is sent.
const STATUS_OPTIONS: Record<string, { value: string; label: string }[]> = {
  draft: [
    { value: 'draft', label: 'Draft' },
    { value: 'confirmed', label: 'Confirmed' },
  ],
  confirmed: [
    { value: 'confirmed', label: 'Confirmed' },
    { value: 'completed', label: 'Completed' },
  ],
  completed: [{ value: 'completed', label: 'Completed' }],
  cancelled: [
    { value: 'cancelled', label: 'Cancelled' },
    { value: 'draft', label: 'Draft' },
  ],
}

interface Customer {
  id: string
  first_name: string
  last_name: string | null
  mobile_number: string | null
  email: string | null
}

/** The form's starting values, from the booking the page loaded. */
function initialFormValues(booking: PrivateBookingWithDetails | null) {
  if (!booking) {
    return {
      status: 'draft',
      customerFirstName: '',
      customerLastName: '',
      contactPhone: '',
      contactEmail: '',
      dateTbd: false,
      internalNotes: '',
      eventDate: '',
      startTime: '',
      endTime: '',
      setupDate: '',
      setupTime: '',
      customer: null as Customer | null,
    }
  }
  const hasTbd = !!booking.internal_notes?.includes(DATE_TBD_NOTE)
  const cleanedNotes = booking.internal_notes
    ? booking.internal_notes
        .split('\n')
        .filter((line) => line.trim() !== DATE_TBD_NOTE)
        .join('\n')
        .trim()
    : ''
  return {
    status: booking.status || 'draft',
    customerFirstName: booking.customer_first_name || booking.customer_name?.split(' ')[0] || '',
    customerLastName: booking.customer_last_name || booking.customer_name?.split(' ').slice(1).join(' ') || '',
    contactPhone: booking.contact_phone || '',
    contactEmail: booking.contact_email || '',
    dateTbd: hasTbd,
    internalNotes: cleanedNotes,
    eventDate: hasTbd ? '' : (booking.event_date || ''),
    startTime: hasTbd ? '' : (booking.start_time || ''),
    endTime: hasTbd ? '' : (booking.end_time || ''),
    setupDate: hasTbd ? '' : (booking.setup_date || ''),
    setupTime: hasTbd ? '' : (booking.setup_time || ''),
    customer: booking.customer
      ? {
          id: booking.customer.id,
          first_name: booking.customer.first_name,
          last_name: booking.customer.last_name,
          mobile_number: booking.customer.phone || null,
          email: booking.customer.email || null,
        }
      : null,
  }
}

interface EditPrivateBookingFormProps {
  bookingId: string
  /** The booking as the page loaded it; null when it could not be loaded. */
  initialBooking: PrivateBookingWithDetails | null
  /** Why the booking could not be loaded, shown in place of the form. */
  loadError?: string | null
  /**
   * False without private_bookings.view_pricing: the deposit and bar tab amounts are left off the
   * form (the page did not send them), so the save does not post them and they stay as they are.
   */
  canViewPricing?: boolean
}

/** The Edit Booking form. The page checks the edit permission and loads the booking first. */
export function EditPrivateBookingForm({
  bookingId: id,
  initialBooking,
  loadError = null,
  canViewPricing = true,
}: EditPrivateBookingFormProps) {
  const router = useRouter()
  const booking = initialBooking
  const error = loadError
  const [initial] = useState(() => initialFormValues(initialBooking))
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(initial.customer)
  const [customerFirstName, setCustomerFirstName] = useState(initial.customerFirstName)
  const [customerLastName, setCustomerLastName] = useState(initial.customerLastName)
  const [contactPhone, setContactPhone] = useState(initial.contactPhone)
  const [contactEmail, setContactEmail] = useState(initial.contactEmail)
  const [dateTbd, setDateTbd] = useState(initial.dateTbd)
  const [eventDate, setEventDate] = useState(initial.eventDate)
  const [startTime, setStartTime] = useState(initial.startTime)
  const [endTime, setEndTime] = useState(initial.endTime)
  const [setupDate, setSetupDate] = useState(initial.setupDate)
  const [setupTime, setSetupTime] = useState(initial.setupTime)
  const [previousEventDate, setPreviousEventDate] = useState(initial.eventDate)
  const [previousStartTime, setPreviousStartTime] = useState(initial.startTime)
  const [previousEndTime, setPreviousEndTime] = useState(initial.endTime)
  const [previousSetupDate, setPreviousSetupDate] = useState(initial.setupDate)
  const [previousSetupTime, setPreviousSetupTime] = useState(initial.setupTime)
  const [internalNotesField, setInternalNotesField] = useState(initial.internalNotes)
  // SOP §12: changing the deposit below the £250 standard needs a recorded
  // GM reason; £0 needs an explicit GM waiver plus reason.
  const [depositAmountDraft, setDepositAmountDraft] = useState<string | null>(null)
  const [statusValue, setStatusValue] = useState(initial.status)
  const formRef = useRef<HTMLFormElement>(null)

  const handleCustomerSelect = (customer: Customer | null) => {
    setSelectedCustomer(customer)
    if (customer) {
      setCustomerFirstName(customer.first_name)
      setCustomerLastName(customer.last_name ?? '')
      setContactPhone(customer.mobile_number || '')
      setContactEmail(customer.email || '')
    }
  }

  const handleToggleDateTbd = (checked: boolean) => {
    setDateTbd(checked)
    if (checked) {
      setPreviousEventDate(eventDate || previousEventDate)
      setPreviousStartTime(startTime || previousStartTime)
      setPreviousEndTime(endTime || previousEndTime)
      setPreviousSetupDate(setupDate || previousSetupDate)
      setPreviousSetupTime(setupTime || previousSetupTime)
      setEventDate('')
      setStartTime('')
      setEndTime('')
      setSetupDate('')
      setSetupTime('')
    } else {
      setEventDate(previousEventDate)
      setStartTime(previousStartTime || DEFAULT_TBD_TIME)
      setEndTime(previousEndTime)
      setSetupDate(previousSetupDate)
      setSetupTime(previousSetupTime)
    }
  }

  const [state, formAction, isPending] = useActionState(
    async (prevState: FormState, formData: FormData) => {
      const result = await updatePrivateBooking(id, formData)
      if (result.success) {
        // Diners, event seats or events already in the rooms that night (D24: warned, not refused).
        if ('warning' in result && result.warning) toast.warning(result.warning, { duration: 12000 })
        else toast.success('Private booking updated successfully')
        router.push(`/private-bookings/${id}`)
      }
      return result
    },
    null
  )

  const customerLabel = booking
    ? booking.customer_name || `${booking.customer_first_name || ''} ${booking.customer_last_name || ''}`.trim() || 'Unknown'
    : 'Unknown'

  // The booking page is titled with the customer's name ("Private Booking" until it loads), so
  // the way back names it the same way.
  const parentTitle = booking
    ? booking.customer_full_name || booking.customer_name || 'Private Booking'
    : 'Private Booking'

  // One header for every state: the title stays put while the booking loads.
  // Full width on purpose (no containerSize), the same as the New Booking form: the cards lay
  // fields out up to three across, and the narrow form column squeezed them against the left edge.
  const layoutProps = {
    title: 'Edit Booking',
    subtitle: booking
      ? `${customerLabel} - ${booking.event_date ? formatDateFull(booking.event_date) : 'Date TBD'}`
      : undefined,
    backButton: { label: `Back to ${parentTitle}`, href: `/private-bookings/${id}` },
  }

  if (error || !booking) {
    return <PageLayout {...layoutProps} error={error || 'Booking not found'} />
  }

  return (
    <PageLayout {...layoutProps}>
          {state && 'error' in state && (
            <Alert tone="danger">
              {state.error}
            </Alert>
          )}

          {/* One form around the page's cards, so every block submits together */}
          <form
            ref={formRef}
            action={formAction}
            className="space-y-6"
          >
          {dateTbd && <input type="hidden" name="date_tbd" value="true" />}
          <input type="hidden" name="default_country_code" value="44" />
          {/* Customer Information */}
          <Card>
            <CardHeader title="Customer Information" />
            <CardBody className="space-y-4">
              {/* Customer Search */}
              <Field label="Change Customer">
                <CustomerSearchInput
                  onCustomerSelect={handleCustomerSelect}
                  placeholder="Search to change customer..."
                  selectedCustomerId={selectedCustomer?.id || booking.customer_id}
                />
              </Field>
              <input type="hidden" name="customer_id" value={selectedCustomer?.id || booking.customer_id || ''} />

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="First Name" required>
                  <Input
                    type="text"
                    name="customer_first_name"
                    id="customer_first_name"
                    required
                    value={customerFirstName}
                    onChange={(e) => setCustomerFirstName(e.target.value)}
                  />
                </Field>

                <Field label="Last Name">
                  <Input
                    type="text"
                    name="customer_last_name"
                    id="customer_last_name"
                    value={customerLastName}
                    onChange={(e) => setCustomerLastName(e.target.value)}
                  />
                </Field>

                <Field label="Contact Phone">
                  <Input
                    type="tel"
                    name="contact_phone"
                    id="contact_phone"
                    value={contactPhone}
                    onChange={(e) => setContactPhone(e.target.value)}
                  />
                </Field>

                <Field label="Contact Email">
                  <Input
                    type="email"
                    name="contact_email"
                    id="contact_email"
                    value={contactEmail}
                    onChange={(e) => setContactEmail(e.target.value)}
                  />
                </Field>

                <Field label="Event Type">
                  <Input
                    type="text"
                    name="event_type"
                    id="event_type"
                    defaultValue={booking.event_type || ''}
                    placeholder="Birthday Party, Wedding, Corporate Event..."
                  />
                </Field>

              <Field label="Booking Source">
                <Select
                  name="source"
                  id="source"
                  defaultValue={booking.source || ''}
                  options={[
                    { value: '', label: 'Select source...' },
                    { value: 'phone', label: 'Phone' },
                    { value: 'email', label: 'Email' },
                    { value: 'walk-in', label: 'Walk-in' },
                    { value: 'website', label: 'Website' },
                    { value: 'referral', label: 'Referral' },
                    { value: 'whatsapp', label: 'WhatsApp' },
                    { value: 'social_media', label: 'Social Media' },
                    { value: 'other', label: 'Other' }
                  ]}
                />
              </Field>

                <Field
                  label="Booking Status"
                  hint="Confirming or completing messages the customer when you save. To cancel, use Change Status on the booking page."
                >
                  <Select
                    name="status"
                    id="status"
                    value={statusValue}
                    onChange={(e) => setStatusValue(e.target.value)}
                    options={STATUS_OPTIONS[booking.status] || []}
                  />
                </Field>
              </div>
            </CardBody>
          </Card>

          {/* Financial Details */}
          <Card>
            <CardHeader title="Financial Details" />
            <CardBody className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {canViewPricing && (
              <Field label="Deposit Amount">
                <Input
                  type="number"
                  name="deposit_amount"
                  id="deposit_amount"
                  min="0"
                  step="0.01"
                  defaultValue={booking.deposit_amount ?? 0}
                  disabled={!!booking.deposit_paid_date}
                  onChange={(e) => setDepositAmountDraft(e.target.value)}
                />
              </Field>
              )}

              <Field
                label="Balance & Final Details Due"
                hint="Clear to auto-recalculate (14 days before the event). The customer is texted when this date changes."
              >
                <Input
                  type="date"
                  name="balance_due_date"
                  id="balance_due_date"
                  disabled={dateTbd}
                  defaultValue={booking.balance_due_date || ''}
                />
              </Field>
            </div>

            {/* SOP §12: reduced/waived deposits need a recorded GM reason */}
            {(() => {
              if (!canViewPricing || booking.deposit_paid_date || depositAmountDraft === null) return null
              const draftValue = Number(depositAmountDraft)
              const originalDeposit = Number(booking.deposit_amount ?? 0)
              if (!Number.isFinite(draftValue) || draftValue === originalDeposit) return null
              if (draftValue > 0 && draftValue < 250) {
                return (
                  <div>
                    <Field
                      label="Reason for reduced deposit (GM discretion)"
                      hint="The standard deposit is £250. Reducing it needs a recorded reason"
                    >
                      <Input
                        type="text"
                        name="deposit_reduction_reason"
                        id="deposit_reduction_reason"
                        required
                        placeholder="e.g. Repeat corporate client"
                      />
                    </Field>
                  </div>
                )
              }
              if (draftValue === 0) {
                return (
                  <div className="space-y-4">
                    <Checkbox
                      name="deposit_waived"
                      value="true"
                      label="Deposit waived (GM approved: venue-hosted/internal event)"
                    />
                    <Field label="Reason for waiving the deposit">
                      <Input
                        type="text"
                        name="deposit_waived_reason"
                        id="deposit_waived_reason"
                        required
                        placeholder="e.g. Venue-hosted event"
                      />
                    </Field>
                  </div>
                )
              }
              return null
            })()}

            <input type="hidden" name="has_open_dispute" value="false" />
            <Checkbox
              name="has_open_dispute"
              value="true"
              defaultChecked={booking.has_open_dispute === true}
              label="Open payment dispute or chargeback"
              description="Cancellation and refund decisions will require manual review while this is selected."
              className="rounded-default border border-border p-3"
            />
            </CardBody>
          </Card>

          {/* Event Details */}
          <Card>
            <CardHeader title="Event Details" />
            <CardBody className="space-y-4">
            {dateTbd && (
              <Alert
                tone="warning"
                title="Lead without confirmed date"
              >
                Keep this booking in draft until the customer confirms the schedule.
              </Alert>
            )}

              <Checkbox
                id="date_tbd"
                name="date_tbd_toggle"
                checked={dateTbd}
                onChange={handleToggleDateTbd}
                label="Event date/time to be confirmed"
              />

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Event Date" required={!dateTbd}>
                  <Input
                    type="date"
                    name="event_date"
                    id="event_date"
                    required={!dateTbd}
                    disabled={dateTbd}
                    value={eventDate}
                    onChange={(e) => setEventDate(e.target.value)}
                  />
                  <div className="mt-2">
                    <HireDateHoursNotice date={dateTbd ? null : eventDate} />
                  </div>
                </Field>

                <Field label="Expected Guests">
                  <Input
                    type="number"
                    name="guest_count"
                    id="guest_count"
                    min="1"
                    defaultValue={booking.guest_count || ''}
                  />
                </Field>

                <Field label="Setup Date">
                  <Input
                    type="date"
                    name="setup_date"
                    id="setup_date"
                    disabled={dateTbd}
                    value={setupDate}
                    onChange={(e) => setSetupDate(e.target.value)}
                  />
                </Field>

                <Field label="Setup Time">
                  <Input
                    type="time"
                    name="setup_time"
                    id="setup_time"
                    disabled={dateTbd}
                    value={setupTime}
                    onChange={(e) => setSetupTime(e.target.value)}
                  />
                </Field>

                <Field label="Start Time" required={!dateTbd}>
                  <Input
                    type="time"
                    name="start_time"
                    id="start_time"
                    required={!dateTbd}
                    disabled={dateTbd}
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                  />
                </Field>

                <Field label="End Time">
                  <Input
                    type="time"
                    name="end_time"
                    id="end_time"
                    disabled={dateTbd}
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                  />
                </Field>
              </div>
            </CardBody>
          </Card>

          {/* Event Details & Risk (SOP intake) */}
          <EventDetailsRiskSection
            showMoney={canViewPricing}
            defaults={{
              layout: booking.layout ?? null,
              guestCountAdults: booking.guest_count_adults ?? null,
              guestCountUnder18: booking.guest_count_under_18 ?? null,
              barTabRequired: booking.bar_tab_required ?? null,
              barTabLimit: booking.bar_tab_limit ?? null,
              barTabPrepaidAmount: booking.bar_tab_prepaid_amount ?? null,
              barTabPreauthReference: booking.bar_tab_preauth_reference ?? null,
              outsideFood: booking.outside_food ?? null,
              highPowerEquipment: booking.high_power_equipment ?? null,
              decorationsPlan: booking.decorations_plan ?? null,
              dogsExpected: booking.dogs_expected ?? null,
              specialRiskNotes: booking.special_risk_notes ?? null,
              communicationPreference: booking.communication_preference ?? null,
              cleardownTime: booking.cleardown_time ?? null,
            }}
          />

          {/* Additional Information */}
          <Card>
            <CardHeader title="Additional Information" />
            <CardBody className="space-y-4">
              <Field label="Customer Requests">
                <Textarea
                  name="customer_requests"
                  id="customer_requests"
                  rows={3}
                  defaultValue={booking.customer_requests || ''}
                  placeholder="Special requests, dietary requirements, etc."
                />
              </Field>

              <Field label="Internal Notes">
                <Textarea
                  name="internal_notes"
                  id="internal_notes"
                  rows={3}
                  value={internalNotesField}
                  onChange={(e) => setInternalNotesField(e.target.value)}
                  placeholder="Staff notes (not visible to customer)"
                />
              </Field>

              <Field label="Contract Note" hint="Shown on the contract exactly as entered">
                <Textarea
                  name="contract_note"
                  id="contract_note"
                  rows={3}
                  defaultValue={booking.contract_note || ''}
                  placeholder="Add a plain-text note to appear on the contract..."
                />
              </Field>

              <Field label="Special Requirements">
                <Textarea
                  name="special_requirements"
                  id="special_requirements"
                  rows={2}
                  defaultValue={booking.special_requirements || ''}
                  placeholder="Equipment needs, layout preferences, technical requirements..."
                />
              </Field>

              <Field label="Accessibility Needs">
                <Textarea
                  name="accessibility_needs"
                  id="accessibility_needs"
                  rows={2}
                  defaultValue={booking.accessibility_needs || ''}
                  placeholder="Wheelchair access, hearing loops, dietary restrictions..."
                />
              </Field>
            </CardBody>
          </Card>

          <FormFooter>
            <LinkButton
              variant="secondary"
              href={`/private-bookings/${id}`}
            >
              Cancel
            </LinkButton>
            <Button
              type="submit"
              variant="primary"
              disabled={isPending}
              loading={isPending}
            >
              Save Changes
            </Button>
          </FormFooter>
        </form>

    </PageLayout>
  )
}
