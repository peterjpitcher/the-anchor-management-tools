'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Card, CardHeader, CardBody, Button, Empty, FormFooter, Input, Select, Checkbox, SubHeading, toast } from '@/ds'
import { saveEventTicketSettings } from '@/app/actions/event-ticket-settings'
import { requiresGuestDetails, type BookingQuestion } from '@/lib/events/booking-questions'
import { londonLocalInputToUtcIso, utcIsoToLondonLocalInput } from '@/lib/dateUtils'

export interface TicketSettingsEvent {
  id: string
  payment_mode?: string | null
  online_discount_type?: string | null
  online_discount_value?: number | string | null
  online_discount_ends_at?: string | null
  booking_questions?: BookingQuestion[] | null
  collect_guest_details?: boolean | null
}

interface Props {
  event: TicketSettingsEvent
  canManage: boolean
  /** Bookings already made. Once there are any, the payment method is locked (D9). */
  activeBookingCount?: number
  /** Reloads the event after a save. Without it the whole page is refreshed instead. */
  onSaved?: () => void | Promise<void>
}

export function EventTicketSettings({ event, canManage, activeBookingCount = 0, onSaved }: Props) {
  const router = useRouter()
  const [mode, setMode] = useState(event.payment_mode || 'free')
  const [discountType, setDiscountType] = useState(event.online_discount_type || '')
  const [discount, setDiscount] = useState(event.online_discount_value == null ? '' : String(event.online_discount_value))
  const [endsAt, setEndsAt] = useState(event.online_discount_ends_at ? utcIsoToLondonLocalInput(event.online_discount_ends_at) : '')
  const [questions, setQuestions] = useState<BookingQuestion[]>(event.booking_questions ?? [])
  // Null until a manager chooses: the switch then follows the payment method (owner decision D4).
  const [collectChoice, setCollectChoice] = useState<boolean | null>(event.collect_guest_details ?? null)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const paid = mode !== 'free'
  const collectGuestDetails = paid && requiresGuestDetails({ collect_guest_details: collectChoice, payment_mode: mode })
  const addQuestion = (label = '') => setQuestions(current => [...current, { id: crypto.randomUUID(), label, type: 'text', required: false }])
  const changeQuestion = (id: string, patch: Partial<BookingQuestion>) => setQuestions(current => current.map(question => question.id === id ? { ...question, ...patch } : question))
  const moveQuestion = (index: number, direction: -1 | 1) => setQuestions(current => {
    const next = [...current]
    ;[next[index], next[index + direction]] = [next[index + direction], next[index]]
    return next
  })
  const save = () => {
    setError(null)
    let deadline: string | null = null
    try {
      deadline = endsAt ? londonLocalInputToUtcIso(endsAt) : null
      if (endsAt && !deadline) throw new Error('Enter a valid discount deadline')
    } catch {
      setError('Enter a valid discount deadline in London time')
      return
    }
    startTransition(async () => {
      try {
        const result = await saveEventTicketSettings(event.id, {
          payment_mode: mode as 'free' | 'cash_only' | 'prepaid',
          online_discount_type: mode === 'prepaid' && discountType ? discountType as 'fixed' | 'percent' : null,
          online_discount_value: mode === 'prepaid' && discountType && discount.trim() ? Number(discount) : null,
          online_discount_ends_at: mode === 'prepaid' && discountType ? deadline : null,
          booking_questions: paid ? questions : [],
          collect_guest_details: collectGuestDetails,
        })
        if (result.error) { setError(result.error); return }
        if (result.warning) toast.warning(result.warning)
        else toast.success('Ticket settings saved')
        if (onSaved) await onSaved()
        else router.refresh()
      } catch { setError('Ticket settings could not be saved. Please try again.') }
    })
  }
  let expired = false
  try { expired = !!endsAt && Date.parse(londonLocalInputToUtcIso(endsAt) ?? '') <= Date.now() } catch { /* Invalid partial input is reported on save. */ }
  // One form in three blocks (payment, online discount, guest questions), each its own card,
  // ending with the one save row.
  return (
    <fieldset disabled={!canManage || pending} className="space-y-6">
      <Card>
        <CardHeader title="Payment and Guest Details" subtitle="Choose how guests pay and what each person needs to tell us" />
        <CardBody>
          <div className="space-y-4">
            <Select label="Payment method" value={mode} onChange={event => setMode(event.target.value)} disabled={activeBookingCount > 0} options={[
              { value: 'free', label: 'Free entry' }, { value: 'cash_only', label: 'Pay on arrival' }, { value: 'prepaid', label: 'Pay online' },
            ]} />
            {activeBookingCount > 0 && (
              <p className="text-sm text-text-muted">
                Locked because {activeBookingCount === 1 ? '1 booking has' : `${activeBookingCount} bookings have`} been made. Guests keep the terms they booked under. You can still change ticket prices for new sales.
              </p>
            )}
            {paid && <>
              <Checkbox
                label="Ask for each guest's name and answers"
                checked={collectGuestDetails}
                onChange={checked => setCollectChoice(checked)}
              />
              <p className="text-sm text-text-muted">
                {collectGuestDetails
                  ? 'Website bookings need a name for every ticket and answers to the questions below. Staff, bar and text bookings take what the guest can give, and the booker adds the rest from their booking link. Each guest can also give their own mobile, used only for this booking.'
                  : 'Bookings only need the booker\'s details, on the website and from staff. Switch this on to ask every guest for their name and answers.'}
                {' '}Events paid online ask by default.
              </p>
              {!collectGuestDetails && questions.length > 0 && (
                <Alert tone="warning" size="sm" role="status">
                  This event has {questions.length === 1 ? 'a guest question' : `${questions.length} guest questions`}, and nobody is asked them while guest details are off. Switch guest details on, or remove the questions, before saving.
                </Alert>
              )}
            </>}
          </div>
        </CardBody>
      </Card>
      {mode === 'prepaid' && (
        <Card>
          <CardHeader title="Online Discount" />
          <CardBody className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Select label="Discount" value={discountType} onChange={event => setDiscountType(event.target.value)} options={[
                { value: '', label: 'No discount' }, { value: 'fixed', label: 'Amount off each ticket (£)' }, { value: 'percent', label: 'Percentage off each ticket (%)' },
              ]} />
              {discountType && <Input label={discountType === 'fixed' ? 'Amount off (£)' : 'Percentage off (%)'} type="number" min="0.01" step="0.01" value={discount} onChange={event => setDiscount(event.target.value)} />}
            </div>
            {discountType && <>
              <Input label="Discount ends (London time)" type="datetime-local" value={endsAt} onChange={event => setEndsAt(event.target.value)} />
              <p className="text-sm text-text-muted">Leave blank to keep the discount until bookings close. A guest who starts checkout before the deadline keeps that price until their payment hold expires.</p>
              {expired && <Alert tone="warning" size="sm" role="status">This deadline has passed. New bookings pay the full ticket price.</Alert>}
            </>}
          </CardBody>
        </Card>
      )}
      {paid && collectGuestDetails && (
        <Card>
          <CardHeader title="Questions for Every Guest" />
          <CardBody className="space-y-4">
            <p className="text-sm text-text-muted">Every guest answers these when they book. Leave this empty to ask for names only. Bookings already made keep the answers they gave.</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={() => addQuestion('Do you have any allergies or dietary requirements?')}>Add Allergy Question</Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => addQuestion('Do you have any accessibility needs we should be aware of?')}>Add Accessibility Question</Button>
            </div>
            {questions.length === 0 && <Empty size="sm" title="No extra questions" description="Guests will only need to give each ticket holder’s name." />}
            {questions.map((question, index) => <div key={question.id} className="space-y-3 rounded-default border border-border p-4">
              <div className="flex items-center justify-between gap-2"><SubHeading>Guest Question {index + 1}</SubHeading>
                <div className="flex gap-1">
                  <Button type="button" variant="ghost" size="sm" aria-label={`Move question ${index + 1} up`} disabled={index === 0} onClick={() => moveQuestion(index, -1)}>Up</Button>
                  <Button type="button" variant="ghost" size="sm" aria-label={`Move question ${index + 1} down`} disabled={index === questions.length - 1} onClick={() => moveQuestion(index, 1)}>Down</Button>
                  <Button type="button" variant="ghost" size="sm" aria-label={`Remove question ${index + 1}`} onClick={() => setQuestions(current => current.filter(item => item.id !== question.id))}>Remove</Button>
                </div>
              </div>
              <Input label={`Question ${index + 1}`} maxLength={240} value={question.label} onChange={event => changeQuestion(question.id, { label: event.target.value })} />
              <Select label={`Answer format for question ${index + 1}`} value={question.type} onChange={event => changeQuestion(question.id, { type: event.target.value as BookingQuestion['type'], options: event.target.value === 'choice' ? [''] : undefined })} options={[
                { value: 'text', label: 'Written answer' }, { value: 'yes_no', label: 'Yes or no' }, { value: 'choice', label: 'Choose one option' },
              ]} />
              {question.type === 'choice' && <Input label={`Options for question ${index + 1} (separate with commas)`} value={(question.options ?? []).join(',')} onChange={event => changeQuestion(question.id, { options: event.target.value.split(',') })} />}
              <Checkbox label="Answer required" checked={question.required} onChange={checked => changeQuestion(question.id, { required: checked })} />
            </div>)}
            <Button type="button" variant="secondary" disabled={questions.length >= 20} onClick={() => addQuestion()}>Add a Question</Button>
          </CardBody>
        </Card>
      )}
      {mode === 'free' && (event.booking_questions?.length ?? 0) > 0 && (
        // BK-016: switching to free entry removes the questions.
        <Alert tone="warning" size="sm" role="status">
          Saving free entry removes this event&apos;s guest questions. Bookings already made keep the answers they gave.
        </Alert>
      )}
      {error && <Alert tone="danger" size="sm">{error}</Alert>}
      {canManage && (
        <FormFooter>
          <Button type="button" variant="primary" onClick={save} loading={pending}>Save Ticket Settings</Button>
        </FormFooter>
      )}
    </fieldset>
  )
}
