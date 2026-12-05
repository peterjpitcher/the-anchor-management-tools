'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { HireDateHoursNotice } from '@/components/private-bookings/HireDateHoursNotice'
import { useRouter } from 'next/navigation'
import { createPrivateBooking } from '@/app/actions/privateBookingActions'
import { StaffMarketingConsentField } from '@/components/features/shared/StaffMarketingConsentField'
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
import { PB_BACK_TO_LIST } from '../_shared/nav'
import { MoreDetails } from './MoreDetails'
import { getTodayIsoDate, toLocalIsoDate } from '@/lib/dateUtils'
interface Customer {
  id: string
  first_name: string
  last_name: string | null
  mobile_number: string | null
  email: string | null
}


/**
 * Which hidden field a message is about, so an error never sits behind a closed section. The
 * server returns one plain message, so this reads it. Each entry lists the fields to try in order;
 * the first one on the page (and, for dates, the first with a value) gets the focus.
 */
const ERROR_FIELD_RULES: ReadonlyArray<{ test: RegExp; fields: string[]; onlyFilled?: boolean }> = [
  { test: /adult guest count/i, fields: ['guest_count_adults'] },
  { test: /under-18 guest count/i, fields: ['guest_count_under_18'] },
  { test: /bar tab limit/i, fields: ['bar_tab_limit'] },
  { test: /bar tab pre-payment/i, fields: ['bar_tab_prepaid_amount'] },
  { test: /waiver with a reason|£0 deposit|waive/i, fields: ['deposit_waived_reason', 'deposit_waived', 'deposit_amount'] },
  { test: /deposit/i, fields: ['deposit_reduction_reason', 'deposit_amount'] },
  { test: /guest count cannot be negative/i, fields: ['guest_count'] },
  { test: /date must be in/i, fields: ['setup_date', 'deposit_due_date', 'balance_due_date'], onlyFilled: true },
  { test: /time must be in/i, fields: ['setup_time', 'end_time', 'cleardown_time'], onlyFilled: true },
]

const formFieldSelector = (name: string): string => `[name="${name}"]`

/** The values of every named control, for the "N filled" count. A checkbox counts as 'true' or ''. */
function readFieldValues(root: HTMLElement): Map<string, string> {
  const values = new Map<string, string>()
  root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input[name], select[name], textarea[name]').forEach((el) => {
    const isCheckable = el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')
    values.set(el.name, isCheckable ? (el.checked ? 'true' : '') : el.value.trim())
  })
  return values
}

export default function NewPrivateBookingPage() {
  const router = useRouter()
  const formRef = useRef<HTMLFormElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // "More details" holds every field an enquiry does not need. It stays mounted when closed, so a
  // collapsed field still submits what it holds.
  const [moreOpen, setMoreOpen] = useState(false)
  const [filledCount, setFilledCount] = useState(0)
  // What the hidden fields held when the page loaded, so "N filled" counts only what staff changed.
  const initialValues = useRef<Map<string, string> | null>(null)
  const [focusRequest, setFocusRequest] = useState<{ names: string[]; onlyFilled: boolean; n: number } | null>(null)
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null)
  const [customerFirstName, setCustomerFirstName] = useState('')
  const [customerLastName, setCustomerLastName] = useState('')
  const [contactPhone, setContactPhone] = useState('')
  const [contactEmail, setContactEmail] = useState('')
  // Staff read the guest the marketing notice and they said yes (owner decision D32).
  const [marketingYes, setMarketingYes] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [dateTbd, setDateTbd] = useState(false)
  // The date being typed, for the closed-day notice (BK-076); the form still submits the input itself.
  const [chosenDate, setChosenDate] = useState<string | null>(null)
  // SOP §12: the £250 standard deposit may only be reduced with a recorded
  // GM reason; £0 requires an explicit GM waiver plus reason.
  const [depositAmountInput, setDepositAmountInput] = useState('250')
  const [depositWaived, setDepositWaived] = useState(false)

  const depositValue = Number(depositAmountInput)
  const showDepositReduction = Number.isFinite(depositValue) && depositValue > 0 && depositValue < 250
  const showDepositWaiver = depositAmountInput.trim() !== '' && depositValue === 0
  useEffect(() => {
    async function checkPermission() {
      const { checkUserPermission } = await import('@/app/actions/rbac')
      const canCreate = await checkUserPermission('private_bookings', 'create')
        || await checkUserPermission('private_bookings', 'manage')
      if (!canCreate) {
        router.replace('/private-bookings')
      }
    }
    void checkPermission()
  }, [router])

  // Update form when customer is selected
  useEffect(() => {
    if (selectedCustomer) {
      setCustomerFirstName(selectedCustomer.first_name)
      setCustomerLastName(selectedCustomer.last_name ?? '')
      setContactPhone(selectedCustomer.mobile_number || '')
      setContactEmail(selectedCustomer.email || '')
    }
  }, [selectedCustomer])

  // Take the first look at the hidden fields once the form is on the page.
  useEffect(() => {
    if (panelRef.current && !initialValues.current) {
      initialValues.current = readFieldValues(panelRef.current)
    }
  }, [])

  const recountFilled = useCallback(() => {
    if (!panelRef.current || !initialValues.current) return
    const now = readFieldValues(panelRef.current)
    let changed = 0
    now.forEach((value, name) => {
      if (value !== (initialValues.current?.get(name) ?? '')) changed += 1
    })
    setFilledCount(changed)
  }, [])

  // Move focus to the field an error is about, once the section holding it is open.
  useEffect(() => {
    if (!focusRequest || !formRef.current) return
    for (const name of focusRequest.names) {
      const el = formRef.current.querySelector<HTMLElement>(formFieldSelector(name))
      if (!el) continue
      // Several date or time fields can share one message: skip any that are empty.
      if (focusRequest.onlyFilled && el instanceof HTMLInputElement && el.value === '') continue
      el.focus()
      return
    }
  }, [focusRequest])

  /** Show an error and, when it is about a field inside "More details", open the section and focus it. */
  const showError = (message: string) => {
    setError(message)
    const rule = ERROR_FIELD_RULES.find((r) => r.test.test(message))
    if (rule) {
      setMoreOpen(true)
      setFocusRequest((prev) => ({ names: rule.fields, onlyFilled: !!rule.onlyFilled, n: (prev?.n ?? 0) + 1 }))
    }
  }

  // A required field inside a closed section would block the browser's own check with "not
  // focusable". Open the section first so the browser can point at it.
  const openForInvalidHiddenField = () => {
    if (moreOpen || !panelRef.current) return
    const invalid = panelRef.current.querySelector<HTMLElement>(':invalid')
    if (!invalid) return
    flushSync(() => setMoreOpen(true))
    invalid.focus()
  }

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setIsSubmitting(true)
    setError('')

    const formData = new FormData(e.currentTarget)

    // Add customer_id if a customer was selected
    if (selectedCustomer) {
      formData.set('customer_id', selectedCustomer.id)
    }

    // A £0 deposit requires the GM waiver to be explicitly confirmed
    if (showDepositWaiver && !depositWaived) {
      showError('A £0 deposit requires a General Manager waiver: please confirm the waiver')
      setIsSubmitting(false)
      return
    }

    try {
      const result = await createPrivateBooking(formData)

      if (result.error) {
        showError(result.error)
        setIsSubmitting(false)
      } else if (result.success && result.data) {
        // Diners, event seats or events already in the rooms that night (D24: warned, not refused).
        if ('warning' in result && result.warning) toast.warning(result.warning, { duration: 12000 })
        else toast.success('Private booking created successfully')
        router.push(`/private-bookings/${result.data.id}`)
      }
    } catch {
      setError('An unexpected error occurred')
      setIsSubmitting(false)
    }
  }

  // Get tomorrow's date as default event date
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  const defaultDate = toLocalIsoDate(tomorrow)

  // Set min date to today and max to 1 year from now
  const today = getTodayIsoDate()
  const oneYearFromNow = new Date()
  oneYearFromNow.setFullYear(oneYearFromNow.getFullYear() + 1)
  const maxDate = toLocalIsoDate(oneYearFromNow)

  // Full width on purpose (no containerSize), like the invoice builder: this is a long form whose
  // cards lay fields out up to three across. In the narrow form column it filled barely half a
  // desktop screen and sat against the left edge.
  return (
    <PageLayout
      title="New Booking"
      subtitle="Create a new venue hire booking"
      backButton={PB_BACK_TO_LIST}
    >
      {/* One form around the page's cards, so every block submits together */}
      <form ref={formRef} onSubmit={handleSubmit} onChange={recountFilled} className="space-y-6">
          {dateTbd && <input type="hidden" name="date_tbd" value="true" />}
          <input type="hidden" name="default_country_code" value="44" />
          {/* Customer Information */}
          <Card>
            <CardHeader title="Customer Information" />
            <CardBody className="space-y-4">
              {/* Customer Search */}
              <Field
                label="Search Existing Customer"
                hint="Select an existing customer, or enter a phone number below to create a new one"
              >
                <CustomerSearchInput
                  onCustomerSelect={setSelectedCustomer}
                  placeholder="Search by name or phone number..."
                />
              </Field>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field
                  label="First Name"
                  required
                >
                  <Input
                    type="text"
                    id="customer_first_name"
                    name="customer_first_name"
                    value={customerFirstName}
                    onChange={(e) => setCustomerFirstName(e.target.value)}
                    required
                    placeholder="John"
                  />
                </Field>
                <Field
                  label="Last Name"
                >
                  <Input
                    type="text"
                    id="customer_last_name"
                    name="customer_last_name"
                    value={customerLastName}
                    onChange={(e) => setCustomerLastName(e.target.value)}
                    placeholder="Smith"
                  />
                </Field>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field
                  label="Phone Number"
                  required={!selectedCustomer}
                >
                  <Input
                    type="tel"
                    id="contact_phone"
                    name="contact_phone"
                    value={contactPhone}
                    onChange={(e) => setContactPhone(e.target.value)}
                    required={!selectedCustomer}
                    placeholder="+1 415 555 2671 or local format"
                    autoComplete="tel"
                    inputMode="tel"
                  />
                </Field>
                <Field
                  label="Email Address"
                >
                  <Input
                    type="email"
                    id="contact_email"
                    name="contact_email"
                    value={contactEmail}
                    onChange={(e) => setContactEmail(e.target.value)}
                    placeholder="john@example.com"
                    autoComplete="email"
                  />
                </Field>
              </div>

              <StaffMarketingConsentField
                idPrefix="private-booking-marketing"
                checked={marketingYes}
                onChange={setMarketingYes}
                disabled={isSubmitting}
              />
              {marketingYes && <input type="hidden" name="marketing_texts_yes" value="true" />}
            </CardBody>
          </Card>

          {/* Event Details: what an enquiry needs */}
          <Card>
            <CardHeader title="Event Details" />
            <CardBody className="space-y-4">
              <Checkbox
                id="date_tbd"
                name="date_tbd_toggle"
                checked={dateTbd}
                onChange={setDateTbd}
                label="Event date/time to be confirmed"
                description="We’ll keep this booking in draft until you add the event details."
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <Field
                label="Event Date"
                required={!dateTbd}
              >
                <Input
                  type="date"
                  id="event_date"
                  name="event_date"
                  required={!dateTbd}
                  defaultValue={defaultDate}
                  min={today}
                  max={maxDate}
                  disabled={dateTbd}
                  onChange={(e) => setChosenDate(e.target.value)}
                />
              </Field>
              <Field
                label="Start Time"
                required={!dateTbd}
              >
                <Input
                  type="time"
                  id="start_time"
                  name="start_time"
                  required={!dateTbd}
                  defaultValue="18:00"
                  disabled={dateTbd}
                />
              </Field>
              <Field
                label="Guest Count"
              >
                <Input
                  type="number"
                  id="guest_count"
                  name="guest_count"
                  min="1"
                  placeholder="50"
                />
              </Field>
              <Field
                label="Event Type"
              >
                <Input
                  type="text"
                  id="event_type"
                  name="event_type"
                  placeholder="Birthday Party, Wedding, Corporate Event..."
                />
              </Field>
              </div>

              <HireDateHoursNotice date={dateTbd ? null : (chosenDate ?? defaultDate)} />
            </CardBody>
          </Card>

          {/* Everything else sits closed, but stays in the form, so it still submits */}
          <MoreDetails
            open={moreOpen}
            onToggle={() => setMoreOpen((open) => !open)}
            hint="times, room setup, notes and more"
            filledCount={filledCount}
            panelRef={panelRef}
          >
            <Card>
              <CardBody>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field
                  label="Booking Source"
                >
                  <Select
                    id="source"
                    name="source"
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
                  label="End Time"
                >
                  <Input
                    type="time"
                    id="end_time"
                    name="end_time"
                    defaultValue="23:00"
                    disabled={dateTbd}
                  />
                </Field>
                </div>
              </CardBody>
            </Card>

            {/* Event Details & Risk (SOP intake) */}
            <EventDetailsRiskSection />

            {/* Setup Details */}
            <Card>
              <CardHeader title="Setup Details" />
              <CardBody>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field
                  label="Setup Date"
                  hint="Leave blank if same as event date"
                >
                  <Input
                    type="date"
                    id="setup_date"
                    name="setup_date"
                  />
                </Field>
                <Field
                  label="Setup Time"
                  hint="When vendors can start setup"
                >
                  <Input
                    type="time"
                    id="setup_time"
                    name="setup_time"
                  />
                </Field>
              </div>
              </CardBody>
            </Card>

            {/* Financial Details */}
            <Card>
              <CardHeader title="Financial Details (Optional)" />
              <CardBody className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <Field
                  label="Deposit Amount (£)"
                  hint="Default is £250"
                >
                  <Input
                    type="number"
                    id="deposit_amount"
                    name="deposit_amount"
                    step="0.01"
                    min="0"
                    value={depositAmountInput}
                    onChange={(e) => setDepositAmountInput(e.target.value)}
                  />
                </Field>
                {/* No default date (BK-110): a date posted with every booking took the manual path, whose
                    cap ended the hold at midnight at the start of its deadline day. */}
                <Field
                  label="Deposit Due (Hold Expiry)"
                  hint="Leave blank for the usual hold: 14 days, or until the balance deadline if that is sooner, and 48 hours (never into the event day) for a booking made within 14 days of the event. Only a date you enter here is used instead."
                >
                  <Input
                    type="date"
                    id="deposit_due_date"
                    name="deposit_due_date"
                  />
                </Field>
                <Field
                  label="Balance & Final Details Due"
                  hint="Balance and final details are due 14 days before the event. Leave blank to auto-calculate"
                >
                  <Input
                    type="date"
                    id="balance_due_date"
                    name="balance_due_date"
                  />
                </Field>
              </div>
              {showDepositReduction && (
                <div>
                  <Field
                    label="Reason for reduced deposit (GM discretion)"
                    hint="The standard deposit is £250. Reducing it needs a recorded reason"
                  >
                    <Input
                      type="text"
                      id="deposit_reduction_reason"
                      name="deposit_reduction_reason"
                      required
                      placeholder="e.g. Repeat corporate client"
                    />
                  </Field>
                </div>
              )}
              {showDepositWaiver && (
                <div className="space-y-4">
                  <Checkbox
                    name="deposit_waived"
                    value="true"
                    checked={depositWaived}
                    onChange={(checked) => setDepositWaived(checked)}
                    label="Deposit waived (GM approved: venue-hosted/internal event)"
                  />
                  <Field label="Reason for waiving the deposit">
                    <Input
                      type="text"
                      id="deposit_waived_reason"
                      name="deposit_waived_reason"
                      required
                      placeholder="e.g. Venue-hosted event"
                    />
                  </Field>
                </div>
              )}
              </CardBody>
            </Card>

            {/* Additional Information */}
            <Card>
              <CardHeader title="Additional Information" />
              <CardBody className="space-y-4">
                <Field
                  label="Customer Requests"
                >
                  <Textarea
                    id="customer_requests"
                    name="customer_requests"
                    rows={3}
                    placeholder="Special requests, dietary requirements, decorations..."
                  />
                </Field>

                <Field
                  label="Internal Notes"
                >
                  <Textarea
                    id="internal_notes"
                    name="internal_notes"
                    rows={3}
                    placeholder="Staff notes, setup requirements, important reminders..."
                  />
                </Field>

                <Field
                  label="Contract Note"
                  hint="Shown on the contract exactly as entered"
                >
                  <Textarea
                    id="contract_note"
                    name="contract_note"
                    rows={3}
                    placeholder="Add a plain-text note to appear on the contract..."
                  />
                </Field>

                <Field
                  label="Special Requirements"
                >
                  <Textarea
                    id="special_requirements"
                    name="special_requirements"
                    rows={2}
                    placeholder="Equipment needs, layout preferences, technical requirements..."
                  />
                </Field>

                <Field
                  label="Accessibility Needs"
                >
                  <Textarea
                    id="accessibility_needs"
                    name="accessibility_needs"
                    rows={2}
                    placeholder="Wheelchair access, hearing loops, dietary restrictions..."
                  />
                </Field>
              </CardBody>
            </Card>
          </MoreDetails>

          {/* Error Message */}
          {error && (
            <Alert tone="danger">
              {error}
            </Alert>
          )}

          {/* Form Actions */}
          <FormFooter>
            <LinkButton
              variant="secondary"
              href="/private-bookings"
            >
              Cancel
            </LinkButton>
            <Button
              type="submit"
              variant="primary"
              disabled={isSubmitting}
              loading={isSubmitting}
              onClick={openForInvalidHiddenField}
            >
              Create Booking
            </Button>
          </FormFooter>
      </form>
    </PageLayout>
  )
}
