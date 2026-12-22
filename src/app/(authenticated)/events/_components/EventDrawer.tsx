'use client'

import { useState, useEffect, useRef, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Alert, Drawer, Button, Field, Input, Select, Textarea, DateTimePicker,
  Checkbox, ConfirmDialog, Empty, FormFooter, PageLoading, Spinner, SubHeading, toast, Switch,
} from '@/ds'
import { Icon } from '@/ds/icons'
import { createEvent, updateEvent } from '@/app/actions/events'
import { EventNightNotice } from './EventNightNotice'
import { EventLifecycleActions } from './EventLifecycleActions'
import { getEventChecklist, toggleEventChecklistTask } from '@/app/actions/event-checklist'
import { generateEventSeoContent } from '@/app/actions/event-content'
import { parseKeywords, keywordsToDisplay, buildKeywordsUnion } from '@/lib/keywords'
import { KeywordStrategyCard } from '@/components/features/events/KeywordStrategyCard'
import { retiredKeywordTierError } from '@/lib/event-seo/website-parity'
import { suggestFocusPhrase } from '@/lib/event-seo/keyword-match'
import { FaqEditor } from '@/components/features/events/FaqEditor'
import { SeoHealthIndicator } from '@/components/features/events/SeoHealthIndicator'
import { EventImagePanel, type EventImagePanelHandle } from './EventImagePanel'
import type { Event } from '@/types/database'
import type { EventCategory } from '@/types/event-categories'
import type { EventChecklistItem } from '@/lib/event-checklist'
import { resolveEventPaymentMode, resolveEventTicketPriceAmount } from '@/lib/events/pricing'
import { utcIsoToLondonLocalInput } from '@/lib/dateUtils'
import { ACCESSIBILITY_NOTES_MAX_LENGTH } from '@/lib/events/field-limits'
import { eventPreflightIssueTextClass } from '../_shared/status-ui'
import { EVENT_SEO_LIMITS } from '@/lib/event-seo/limits'
import { titleCarriesDate, websiteEventPageTitle } from '@/lib/event-seo/website-parity'

/**
 * Highlights are edited one per line. They used to be one comma separated line, so a highlight
 * with a comma in it ("Two rounds, one jackpot") was split in two on save.
 */
function splitHighlights(text: string): string[] {
  return text.split(/\n/).map((h) => h.trim()).filter(Boolean)
}

type GenerationPhase = 'checking' | 'drafting' | null

interface PreflightIssue {
  type: 'error' | 'warning'
  message: string
}

interface EventDrawerProps {
  open: boolean
  onClose: () => void
  event?: Event | null
  categories: EventCategory[]
  onSave: () => void
  /** Seats already booked, shown beside the ticket limit (BK-036). */
  seatsSold?: number
  /**
   * Starting values for a new event, used by "Make this date a full event" on a repeating event.
   * Ignored when `event` is set.
   */
  prefill?: EventDrawerPrefill | null
  /** Called once a new event has been created, with its id, before the drawer closes. */
  onCreated?: (eventId: string) => void | Promise<void>
}

export interface EventDrawerPrefill {
  name: string
  categoryId: string | null
  date: string
  /** HH:MM, London. */
  time: string
  /** HH:MM, London. */
  endTime: string
  shortDescription?: string | null
  /** From a repeating event: what describes the night carries over; dated SEO copy does not. */
  brief?: string | null
  performerName?: string | null
  performerType?: string | null
  isFree?: boolean
  price?: number | null
  longDescription?: string | null
  highlights?: string[]
  primaryKeywords?: string[]
  secondaryKeywords?: string[]
  localSeoKeywords?: string[]
  imageAltText?: string | null
  accessibilityNotes?: string | null
}

const STATUS_OPTIONS = [
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'rescheduled', label: 'Rescheduled' },
  { value: 'sold_out', label: 'Sold Out' },
  { value: 'draft', label: 'Draft' },
]

/**
 * Cancelled and Postponed are not plain choices: they refund and message guests, so they go
 * through Cancel event and Postpone event, which show who is affected first (BK-026, D8). An event
 * already in one of them still shows it, and choosing another status reinstates it.
 */
export function statusOptionsFor(currentStatus: string | null | undefined): Array<{ value: string; label: string }> {
  if (currentStatus === 'cancelled') return [{ value: 'cancelled', label: 'Cancelled' }, ...STATUS_OPTIONS]
  if (currentStatus === 'postponed') return [{ value: 'postponed', label: 'Postponed' }, ...STATUS_OPTIONS]
  return STATUS_OPTIONS
}

const BOOKING_MODE_OPTIONS = [
  { value: 'table', label: 'Table bookings' },
  { value: 'general', label: 'Tickets (no assigned seats)' },
  { value: 'communal', label: 'Communal table seating' },
]

const PERFORMER_TYPE_OPTIONS = [
  { value: '', label: 'Select type...' },
  { value: 'MusicGroup', label: 'Music Group / Band' },
  { value: 'Person', label: 'Solo Performer' },
  { value: 'TheaterGroup', label: 'Theatre Group' },
  { value: 'DanceGroup', label: 'Dance Group' },
  { value: 'ComedyGroup', label: 'Comedy Group' },
  { value: 'Organization', label: 'Organisation' },
]

export function EventDrawer({ open, onClose, event, categories, onSave, seatsSold, prefill = null, onCreated }: EventDrawerProps) {
  const router = useRouter()
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [validationAttempt, setValidationAttempt] = useState(0)
  const errorSummaryRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (Object.keys(fieldErrors).length) errorSummaryRef.current?.focus()
  }, [validationAttempt])
  const isEdit = !!event
  const existingPaid = !!event && resolveEventPaymentMode(event) !== 'free'
  const [isPending, startTransition] = useTransition()

  function clearFieldError(field: string): void {
    setFieldErrors(current => {
      if (!(field in current)) return current
      const next = { ...current }
      delete next[field]
      return next
    })
  }

  // ── Basic info ──
  const [name, setName] = useState('')
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [endTime, setEndTime] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [status, setStatus] = useState('scheduled')
  const [capacity, setCapacity] = useState('')
  const [seatedCapacity, setSeatedCapacity] = useState('')
  const [standingCapacity, setStandingCapacity] = useState('0')
  const [standingCapacityChanged, setStandingCapacityChanged] = useState(false)
  const [brief, setBrief] = useState('')

  // ── Time & schedule ──
  const [doorsTime, setDoorsTime] = useState('')
  const [lastEntryTime, setLastEntryTime] = useState('')
  const [durationMinutes, setDurationMinutes] = useState('')

  // ── Performer ──
  const [performerName, setPerformerName] = useState('')
  const [performerType, setPerformerType] = useState('')

  // ── Pricing & booking ──
  const [price, setPrice] = useState('')
  const [isFree, setIsFree] = useState(true)
  const [paymentMode, setPaymentMode] = useState('free')
  const [bookingMode, setBookingMode] = useState('table')
  const [bookingUrl, setBookingUrl] = useState('')
  const [bookingsEnabled, setBookingsEnabled] = useState(true)
  const [bookingCutoffAt, setBookingCutoffAt] = useState('')
  const [promoSmsEnabled, setPromoSmsEnabled] = useState(true)

  // ── Image ──
  const [heroImageUrl, setHeroImageUrl] = useState('')
  // Set once a new event has been created, so the drawer can switch to edit mode
  // in place and upload whatever artwork was queued before it existed.
  const [createdEventId, setCreatedEventId] = useState<string | null>(null)
  const [queuedImageCount, setQueuedImageCount] = useState(0)
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false)
  // A change that affects booked guests comes back from the server with a summary to confirm.
  const [changeConfirmation, setChangeConfirmation] = useState<string[] | null>(null)
  const imagePanelRef = useRef<EventImagePanelHandle>(null)
  const activeEventId = event?.id ?? createdEventId

  // ── SEO & content ──
  const [slug, setSlug] = useState('')
  const [metaTitle, setMetaTitle] = useState('')
  const [metaDescription, setMetaDescription] = useState('')
  const [shortDescription, setShortDescription] = useState('')
  const [longDescription, setLongDescription] = useState('')
  const [highlights, setHighlights] = useState('')
  const [imageAltText, setImageAltText] = useState('')
  const [cancellationPolicy, setCancellationPolicy] = useState('')
  const [accessibilityNotes, setAccessibilityNotes] = useState('')

  // ── Keywords ──
  const [primaryKeywords, setPrimaryKeywords] = useState('')
  const [secondaryKeywords, setSecondaryKeywords] = useState('')
  const [localSeoKeywords, setLocalSeoKeywords] = useState('')

  // ── FAQs ──
  const [faqs, setFaqs] = useState<{ question: string; answer: string; sort_order?: number }[]>([])
  const [faqsModified, setFaqsModified] = useState(false)

  // ── Checklist ──
  const [checklistItems, setChecklistItems] = useState<EventChecklistItem[]>([])
  const [checklistLoading, setChecklistLoading] = useState(false)
  // '' follows the category, 'true' and 'false' are this event's own setting.
  const [checklistSetting, setChecklistSetting] = useState('')
  const categoryChecklistEnabled =
    categories.find((c) => c.id === categoryId)?.default_marketing_checklist_enabled ?? true
  const checklistOn = checklistSetting === '' ? categoryChecklistEnabled : checklistSetting === 'true'

  // ── AI content ──
  const [aiLoading, setAiLoading] = useState(false)
  const [generationPhase, setGenerationPhase] = useState<GenerationPhase>(null)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [preflightIssues, setPreflightIssues] = useState<PreflightIssue[]>([])

  // Elapsed timer for generation feedback
  useEffect(() => {
    if (!aiLoading) {
      setElapsedSeconds(0)
      return
    }
    const start = Date.now()
    const interval = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - start) / 1000))
    }, 1000)
    return () => clearInterval(interval)
  }, [aiLoading])

  // Initialize form when event changes
  useEffect(() => {
    setFieldErrors({})
    setStandingCapacityChanged(false)
    if (event) {
      setName(event.name || '')
      setDate(event.date || '')
      setTime(event.time || '')
      setEndTime(event.end_time || '')
      setCategoryId(event.category_id || '')
      setStatus(event.event_status || 'scheduled')
      setCapacity(event.capacity?.toString() || '')
      setSeatedCapacity(event.seated_capacity?.toString() || '')
      setStandingCapacity(event.resolved_standing_capacity?.toString() ?? event.standing_capacity?.toString() ?? '')
      setBrief(event.brief || '')
      setDoorsTime(event.doors_time || '')
      setLastEntryTime(event.last_entry_time || '')
      setDurationMinutes(event.duration_minutes?.toString() || '')
      setPerformerName(event.performer_name || '')
      setPerformerType(event.performer_type || '')
      const resolvedPrice = resolveEventTicketPriceAmount(event)
      const resolvedPaymentMode = resolveEventPaymentMode(event)
      setPrice(resolvedPrice > 0 ? resolvedPrice.toString() : '0')
      setIsFree(resolvedPrice === 0 && resolvedPaymentMode === 'free')
      setPaymentMode(resolvedPaymentMode)
      setBookingMode(event.booking_mode || 'table')
      setBookingUrl(event.booking_url || '')
      setBookingsEnabled(event.bookings_enabled ?? true)
      setBookingCutoffAt(event.booking_cutoff_at ? utcIsoToLondonLocalInput(event.booking_cutoff_at) : '')
      setPromoSmsEnabled(event.promo_sms_enabled ?? true)
      setChecklistSetting(event.marketing_checklist_enabled == null ? '' : String(event.marketing_checklist_enabled))
      setHeroImageUrl(event.hero_image_url || '')
      setSlug(event.slug || '')
      setMetaTitle(event.meta_title || '')
      setMetaDescription(event.meta_description || '')
      setShortDescription(event.short_description || '')
      setLongDescription(event.long_description || '')
      setHighlights(event.highlights?.join('\n') || '')
      setImageAltText((event as any).image_alt_text ?? '')
      setCancellationPolicy((event as any).cancellation_policy ?? '')
      setAccessibilityNotes((event as any).accessibility_notes ?? '')
      setPrimaryKeywords(keywordsToDisplay((event as any).primary_keywords))
      setSecondaryKeywords(keywordsToDisplay((event as any).secondary_keywords))
      setLocalSeoKeywords(keywordsToDisplay((event as any).local_seo_keywords))
      const eventFaqs = (event as any).event_faqs as Array<{ question: string; answer: string; sort_order?: number }> | undefined
      setFaqs(eventFaqs?.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)) ?? [])
      setFaqsModified(false)
    } else {
      setName('')
      setDate('')
      setTime('')
      setEndTime('')
      setCategoryId('')
      setStatus('scheduled')
      setCapacity('')
      setSeatedCapacity('')
      setStandingCapacity('0')
      setBrief('')
      setDoorsTime('')
      setLastEntryTime('')
      setDurationMinutes('')
      setPerformerName('')
      setPerformerType('')
      setPrice('')
      setIsFree(true)
      setPaymentMode('free')
      setBookingMode('table')
      setBookingUrl('')
      setBookingsEnabled(true)
      setBookingCutoffAt('')
      setPromoSmsEnabled(true)
      setChecklistSetting('')
      setHeroImageUrl('')
      setSlug('')
      setMetaTitle('')
      setMetaDescription('')
      setShortDescription('')
      setLongDescription('')
      setHighlights('')
      setImageAltText('')
      setCancellationPolicy('')
      setAccessibilityNotes('')
      setPrimaryKeywords('')
      setSecondaryKeywords('')
      setLocalSeoKeywords('')
      setFaqs([])
      setFaqsModified(false)
      if (prefill) {
        setName(prefill.name)
        setDate(prefill.date)
        setTime(prefill.time)
        setEndTime(prefill.endTime)
        setCategoryId(prefill.categoryId ?? '')
        setShortDescription(prefill.shortDescription ?? '')
        if (prefill.brief) setBrief(prefill.brief)
        if (prefill.performerName) setPerformerName(prefill.performerName)
        if (prefill.performerType) setPerformerType(prefill.performerType)
        if (prefill.isFree === false && prefill.price) {
          setPaymentMode('cash_only')
          setIsFree(false)
          setPrice(prefill.price.toFixed(2))
        }
        if (prefill.longDescription) setLongDescription(prefill.longDescription)
        if (prefill.highlights?.length) setHighlights(prefill.highlights.join('\n'))
        if (prefill.primaryKeywords?.length) setPrimaryKeywords(keywordsToDisplay(prefill.primaryKeywords))
        if (prefill.secondaryKeywords?.length) setSecondaryKeywords(keywordsToDisplay(prefill.secondaryKeywords))
        if (prefill.localSeoKeywords?.length) setLocalSeoKeywords(keywordsToDisplay(prefill.localSeoKeywords))
        if (prefill.imageAltText) setImageAltText(prefill.imageAltText)
        if (prefill.accessibilityNotes) setAccessibilityNotes(prefill.accessibilityNotes)
      }
    }
  }, [event, prefill])

  // A fresh open must not inherit the id of the event created last time round.
  useEffect(() => {
    if (!open) {
      setCreatedEventId(null)
      setQueuedImageCount(0)
      setConfirmCloseOpen(false)
    }
  }, [open])

  // Queued files exist only in memory, so a reload would discard them silently.
  useEffect(() => {
    if (queuedImageCount === 0) return
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [queuedImageCount])

  // Auto-calculate duration when start/end time changes
  useEffect(() => {
    if (time && endTime) {
      const [startH, startM] = time.split(':').map(Number)
      const [endH, endM] = endTime.split(':').map(Number)
      const startTotal = startH * 60 + startM
      let endTotal = endH * 60 + endM
      if (endTotal < startTotal) endTotal += 24 * 60
      setDurationMinutes((endTotal - startTotal).toString())
    }
  }, [time, endTime])

  // Load checklist for existing events
  useEffect(() => {
    if (event?.id && open) {
      setChecklistLoading(true)
      getEventChecklist(event.id).then((result) => {
        if (result.success && result.items) {
          setChecklistItems(result.items)
        }
        setChecklistLoading(false)
      }).catch(() => {
        // A failed background read leaves the checklist empty; nothing else to show here.
        setChecklistLoading(false)
      })
    } else {
      setChecklistItems([])
    }
  }, [event?.id, open])

  const categoryOptions = [
    { value: '', label: 'Select category' },
    ...categories.map((c) => ({ value: c.id, label: c.name })),
  ]

  function handleCategoryChange(selectedCategoryId: string) {
    setCategoryId(selectedCategoryId)
    const cat = categories.find(c => c.id === selectedCategoryId)
    if (!cat) return

    if (!name && cat.name) setName(cat.name)
    if (!time && cat.default_start_time) setTime(cat.default_start_time)
    if (!endTime && cat.default_end_time) setEndTime(cat.default_end_time)
    if (cat.default_price !== null && cat.default_price !== undefined) {
      setPrice(cat.default_price.toString())
      setIsFree(cat.default_is_free)
    }
    if (cat.default_booking_mode === 'general' && cat.default_capacity) setCapacity(cat.default_capacity.toString())
    setBookingMode(cat.default_booking_mode === 'mixed' ? 'table' : cat.default_booking_mode || 'table')
    setPaymentMode(cat.default_payment_mode || (cat.default_is_free ? 'free' : 'cash_only'))
    if (!performerName && cat.default_performer_name) setPerformerName(cat.default_performer_name)
    if (!performerType && cat.default_performer_type) setPerformerType(cat.default_performer_type)
    if (!heroImageUrl && cat.default_image_url) setHeroImageUrl(cat.default_image_url)
    if (!shortDescription && cat.short_description) setShortDescription(cat.short_description)
    if (!longDescription && cat.long_description) setLongDescription(cat.long_description)
    if (!highlights && cat.highlights) setHighlights(cat.highlights.join('\n'))
    if (!metaTitle && cat.meta_title) setMetaTitle(cat.meta_title)
    if (!metaDescription && cat.meta_description) setMetaDescription(cat.meta_description)
    const catAny = cat as any
    if (!primaryKeywords && catAny.primary_keywords?.length) setPrimaryKeywords(keywordsToDisplay(catAny.primary_keywords))
    if (!secondaryKeywords && catAny.secondary_keywords?.length) setSecondaryKeywords(keywordsToDisplay(catAny.secondary_keywords))
    if (!localSeoKeywords && catAny.local_seo_keywords?.length) setLocalSeoKeywords(keywordsToDisplay(catAny.local_seo_keywords))
    if (!cancellationPolicy && catAny.cancellation_policy) setCancellationPolicy(catAny.cancellation_policy)
    if (!accessibilityNotes && catAny.accessibility_notes) setAccessibilityNotes(catAny.accessibility_notes)
    if (!imageAltText && catAny.image_alt_text) setImageAltText(catAny.image_alt_text)
    if (cat.faqs?.length) {
      setFaqs(cat.faqs.map((faq, index) => ({ ...faq, sort_order: index })))
    }
    if (!durationMinutes && cat.default_duration_minutes) setDurationMinutes(cat.default_duration_minutes.toString())
    if (!doorsTime && cat.default_doors_time) setDoorsTime(cat.default_doors_time)
    if (!lastEntryTime && cat.default_last_entry_time) setLastEntryTime(cat.default_last_entry_time)
    if (!bookingUrl && cat.default_booking_url) setBookingUrl(cat.default_booking_url)
    if (!event) {
      if (cat.default_promo_sms_enabled !== undefined) setPromoSmsEnabled(cat.default_promo_sms_enabled)
      if (cat.default_bookings_enabled !== undefined) setBookingsEnabled(cat.default_bookings_enabled)
    }
    if (!slug && cat.name && date) {
      setSlug(cat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + date)
    }
  }

  function handleSave() {
    if (!name.trim()) {
      toast.error('Event name is required')
      return
    }
    if (!date) {
      toast.error('Event date is required')
      return
    }

    if (!existingPaid && paymentMode !== 'free' && (!price.trim() || !Number.isFinite(Number(price)) || Number(price) <= 0)) {
      toast.error('Enter a ticket price above £0, or choose Free entry')
      return
    }

    const retiredKeywords = retiredKeywordTierError({
      primary: parseKeywords(primaryKeywords),
      secondary: parseKeywords(secondaryKeywords),
      local: parseKeywords(localSeoKeywords),
    })
    if (retiredKeywords) {
      toast.error(retiredKeywords)
      return
    }

    startTransition(() => submit(false))
  }

  async function submit(confirmedChanges: boolean) {
    {
      const formData = new FormData()
      if (confirmedChanges) formData.set('confirmed_changes', 'true')
      formData.set('name', name)
      formData.set('date', date)
      formData.set('time', time)
      if (endTime) formData.set('end_time', endTime)
      if (categoryId) formData.set('category_id', categoryId)
      formData.set('event_status', status)
      formData.set('booking_mode', bookingMode)
      if (bookingMode === 'communal' && (!event || event.booking_mode !== 'communal' || standingCapacityChanged)) {
        formData.set('standing_capacity', standingCapacity || '0')
      }
      if (bookingMode === 'general') {
        formData.set('capacity', capacity)
      }

      // Performer
      if (performerName.trim()) formData.set('performer_name', performerName.trim())
      if (performerType) formData.set('performer_type', performerType)

      // Pricing & booking
      if (!event || (!existingPaid && paymentMode !== 'free')) {
        formData.set('price', price || '0')
        formData.set('is_free', String(isFree))
        formData.set('payment_mode', paymentMode)
      }
      if (bookingUrl.trim()) formData.set('booking_url', bookingUrl.trim())
      formData.set('bookings_enabled', String(bookingsEnabled))
      formData.set('booking_cutoff_at', bookingCutoffAt) // London wall-time or '' (cleared)
      formData.set('promo_sms_enabled', String(promoSmsEnabled))
      formData.set('marketing_checklist_enabled', checklistSetting)

      // Time & schedule
      if (doorsTime) formData.set('doors_time', doorsTime)
      if (lastEntryTime) formData.set('last_entry_time', lastEntryTime)
      if (durationMinutes) formData.set('duration_minutes', durationMinutes)

      // Image
      if (heroImageUrl) {
        formData.set('hero_image_url', heroImageUrl)
        formData.set('thumbnail_image_url', heroImageUrl)
        formData.set('poster_image_url', heroImageUrl)
      }

      // Brief & description
      if (brief.trim()) formData.set('brief', brief.trim())
      if (shortDescription.trim()) formData.set('short_description', shortDescription.trim())
      if (longDescription.trim()) formData.set('long_description', longDescription.trim())
      if (highlights) formData.set('highlights', JSON.stringify(splitHighlights(highlights)))

      // SEO
      if (slug.trim()) formData.set('slug', slug.trim())
      if (metaTitle.trim()) formData.set('meta_title', metaTitle.trim())
      if (metaDescription.trim()) formData.set('meta_description', metaDescription.trim())
      if (imageAltText.trim()) formData.set('image_alt_text', imageAltText.trim())
      if (cancellationPolicy.trim()) formData.set('cancellation_policy', cancellationPolicy.trim())
      if (accessibilityNotes.trim()) formData.set('accessibility_notes', accessibilityNotes.trim())

      // Keywords
      const pk = parseKeywords(primaryKeywords)
      const sk = parseKeywords(secondaryKeywords)
      const lk = parseKeywords(localSeoKeywords)
      formData.set('primary_keywords', JSON.stringify(pk))
      formData.set('secondary_keywords', JSON.stringify(sk))
      formData.set('local_seo_keywords', JSON.stringify(lk))
      formData.set('keywords', JSON.stringify(buildKeywordsUnion(pk, sk, lk)))

      // FAQs
      if (faqsModified) {
        formData.set('faqs', JSON.stringify(faqs.filter(f => f.question && f.answer)))
      }

      const targetId = activeEventId
      const result = targetId
        ? await updateEvent(targetId, formData)
        : await createEvent(formData)

      if ('confirmation' in result && result.confirmation) {
        // Nothing was saved. The manager reads who it affects and saves again to go ahead.
        setChangeConfirmation(result.confirmation.lines)
        return
      }

      if ('error' in result && result.error) {
        setFieldErrors(('fieldErrors' in result ? result.fieldErrors : undefined) ?? {})
        setValidationAttempt(attempt => attempt + 1)
        toast.error(result.error)
        return
      }

      const newEventId =
        !targetId && 'data' in result ? (result.data as { id?: string } | undefined)?.id ?? null : null

      toast.success(targetId ? 'Event updated' : 'Event created')
      const savedWarning = 'warning' in result ? (result as { warning?: string }).warning : undefined
      if (savedWarning) toast.warning(savedWarning)

      // Refresh the list behind the drawer either way.
      onSave()

      // Artwork chosen before the event existed has nowhere to go until now. The
      // drawer stays open and switches to edit mode so the uploads have a UI to
      // report into, rather than being discarded when it unmounts.
      if (newEventId) {
        setCreatedEventId(newEventId)
        if (onCreated) await onCreated(newEventId)
        if (imagePanelRef.current?.hasQueuedFiles()) {
          const failures = await imagePanelRef.current.flushQueue(newEventId)
          if (failures > 0) {
            toast.error(
              `${failures} image${failures === 1 ? '' : 's'} did not upload. Try again from the tile.`
            )
            return
          }
        }
        onClose()
        if (paymentMode !== 'free') router.push(`/events/${newEventId}?tab=tickets`)
        return
      }

      if (targetId) {
        onClose()
        if (!existingPaid && paymentMode !== 'free') router.push(`/events/${targetId}?tab=tickets`)
      }
    }
  }

  async function handleToggleChecklist(taskKey: string, completed: boolean) {
    if (!event?.id) return
    const result = await toggleEventChecklistTask(event.id, taskKey, !completed)
    if (result.success) {
      setChecklistItems((prev) =>
        prev.map((item) =>
          item.key === taskKey ? { ...item, completed: !completed } : item
        )
      )
    }
  }

  function checkPreflightRequirements(): PreflightIssue[] {
    const issues: PreflightIssue[] = []

    // Hard requirements
    if (!name?.trim()) {
      issues.push({ type: 'error', message: 'Event name is required' })
    }
    if (!date) {
      issues.push({ type: 'error', message: 'Event date is required' })
    }

    const pk = parseKeywords(primaryKeywords)
    if (pk.length === 0) {
      issues.push({ type: 'error', message: 'Add a focus phrase: the one search this page should be found for.' })
    }
    const retiredKeywords = retiredKeywordTierError({
      primary: pk,
      secondary: parseKeywords(secondaryKeywords),
      local: parseKeywords(localSeoKeywords),
    })
    if (retiredKeywords) {
      issues.push({ type: 'error', message: retiredKeywords })
    }

    // Check for at least one detail source beyond just the name
    const hasDetail = !!(
      brief?.trim() ||
      (categoryId && categories.find(c => c.id === categoryId)?.name) ||
      performerName?.trim() ||
      price?.trim() ||
      isFree ||
      longDescription?.trim()
    )
    if (!hasDetail) {
      issues.push({ type: 'error', message: 'Add a brief, category, performer, or price to give the AI enough context' })
    }

    // Soft warnings
    if (!time) {
      issues.push({ type: 'warning', message: 'No event time, so timing details will be omitted' })
    }

    return issues
  }

  async function handleGenerateSeo() {
    // Client-side preflight
    const issues = checkPreflightRequirements()
    setPreflightIssues(issues)

    const errors = issues.filter(i => i.type === 'error')
    if (errors.length > 0) {
      toast.error(errors.map(e => e.message).join('. '))
      return
    }

    setAiLoading(true)
    setGenerationPhase('checking')

    try {
      if (!slug && name && date) {
        setSlug(name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + date)
      }

      setGenerationPhase('drafting')

      const selectedCategory = categoryId ? categories.find(c => c.id === categoryId) : undefined
      const pk = parseKeywords(primaryKeywords)
      const sk = parseKeywords(secondaryKeywords)
      const lk = parseKeywords(localSeoKeywords)
      const result = await generateEventSeoContent({
        eventId: event?.id ?? null,
        name: name.trim(),
        date: date || null,
        time: time || null,
        endTime: endTime || null,
        categoryName: selectedCategory?.name ?? null,
        capacity: bookingMode !== 'general'
          ? event?.resolved_capacity ?? null
          : capacity ? parseInt(capacity) : null,
        brief: brief.trim() || null,
        performerName: performerName.trim() || null,
        performerType: performerType.trim() || null,
        price: price ? parseFloat(price) : null,
        isFree,
        bookingUrl: bookingUrl.trim() || null,
        bookingsEnabled,
        existingShortDescription: shortDescription || null,
        existingLongDescription: longDescription || null,
        existingMetaTitle: metaTitle || null,
        existingMetaDescription: metaDescription || null,
        existingHighlights: splitHighlights(highlights),
        primaryKeywords: pk,
        secondaryKeywords: sk,
        localSeoKeywords: lk,
      })

      if (!result.success) {
        toast.error(result.error ?? 'Failed to generate SEO content')
        return
      }

      // Only update fields on success; never overwrite existing content on failure
      const d = result.data
      if (d.metaTitle) setMetaTitle(d.metaTitle)
      if (d.metaDescription) setMetaDescription(d.metaDescription)
      if (d.shortDescription) setShortDescription(d.shortDescription)
      if (d.longDescription) setLongDescription(d.longDescription)
      if (d.highlights) setHighlights(d.highlights.join('\n'))
      // A published event, or one with bookings, keeps its address; the server sends it back unchanged.
      if (d.slug && !d.slugLocked) setSlug(d.slug)
      if (d.imageAltText) setImageAltText(d.imageAltText)
      if (d.faqs?.length) {
        setFaqs(d.faqs.map((faq: { question: string; answer: string }, i: number) => ({ ...faq, sort_order: i })))
        setFaqsModified(true)
      }
      if (d.cancellationPolicy) setCancellationPolicy(d.cancellationPolicy)
      if (d.accessibilityNotes) setAccessibilityNotes(d.accessibilityNotes)
      setPreflightIssues([])
      toast.success('SEO content drafted. Check the health score below')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'SEO generation failed unexpectedly'
      toast.error(message)
    } finally {
      setAiLoading(false)
      setGenerationPhase(null)
    }
  }

  // The page title the website builds from the name, date and stored title (its getEventPageTitle).
  const titlePreviewOnSale = websiteEventPageTitle({ name: name.trim(), metaTitle, date: date || null }, false)
  const titlePreviewAfter = websiteEventPageTitle({ name: name.trim(), metaTitle, date: date || null }, true)
  const metaTitleWarning = titleCarriesDate(metaTitle)
    ? 'Take the date out. A stored date fixes the search title for good and drops the year after the night.'
    : metaTitle.length > EVENT_SEO_LIMITS.metaTitleChars.max
      ? `Keep it to ${EVENT_SEO_LIMITS.metaTitleChars.max} characters so the website can add the date.`
      : undefined
  // Published, or already booked: the address is live.
  const addressIsLive = Boolean(event && (event.event_status !== 'draft' || (seatsSold ?? 0) > 0))

  // Queued artwork lives in component state only, so closing the drawer or
  // reloading the page loses it. There was no guard here at all before.
  function requestClose() {
    if (queuedImageCount > 0) {
      setConfirmCloseOpen(true)
      return
    }
    onClose()
  }
  const queuedImageNoun = queuedImageCount === 1 ? 'image' : 'images'

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      title={isEdit ? 'Edit Event' : 'New Event'}
      width="640px"
    >
      <div className="flex flex-col gap-6">
        {Object.keys(fieldErrors).length > 0 && (
          // Focused after a failed save, so the summary is read out first.
          <div ref={errorSummaryRef} tabIndex={-1} className="rounded-default focus-visible:outline-hidden focus-visible:shadow-ring">
            <Alert tone="danger">
              <p>Please correct the following fields and save again:</p>
              <ul>
                {Object.entries(fieldErrors).map(([field, message]) => (
                  <li key={field}>{field.replace(/_/g, ' ')}: {message}</li>
                ))}
              </ul>
            </Alert>
          </div>
        )}

        {/* ── Basic Info ── */}
        <FieldGroup title="Basic Info">
          <div className="flex flex-col gap-3">
            <Input
              label="Event Name *"
            error={fieldErrors.name}
              value={name}
              onChange={(e) => { setName(e.target.value); clearFieldError('name') } }
              placeholder="Enter event name"
            />
            <Select
              label="Category"
              options={categoryOptions}
              value={categoryId}
              onChange={(e) => handleCategoryChange(e.target.value)}
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Event date">
                <DateTimePicker
                  type="date"
                  value={date}
                  onChange={setDate}
                />
              </Field>
              <Select
                label="Status"
                options={statusOptionsFor(event?.event_status)}
                value={status}
                onChange={(e) => setStatus(e.target.value)}
              />
            </div>
            <EventNightNotice date={date} eventId={event?.id ?? null} />
            {bookingMode !== 'general' ? (
              <div className="space-y-3">
                <p className="text-sm text-text-muted">Seating is limited by the tables available during this event. Each booking must fit the available seating.</p>
                {event && event.date === date && event.time === time && event.booking_mode === bookingMode && (
                  <p className="text-sm text-text-muted">{event?.capacity_unavailable || event?.seated_remaining == null
                    ? 'Seating availability is currently unavailable.'
                    : `${event.seated_remaining} seats currently available. Availability is checked again when booking.`}</p>
                )}
                {bookingMode === 'communal' && seatedCapacity && <p className="text-sm text-text-muted">Existing seating limit: {seatedCapacity}</p>}
                {bookingMode === 'communal' && <Input
                  label="Standing ticket limit"
                  type="number"
                  min="0"
                  step="1"
                  value={standingCapacity}
                  placeholder="Availability unknown"
                  onChange={(e) => { setStandingCapacity(e.target.value); setStandingCapacityChanged(true) }}
                />}
                {bookingMode === 'communal' && <p className="text-sm text-text-muted">Guests can buy standing tickets once all seats are booked. Standing tickets do not include a seat. Set the limit to 0 for seated bookings only.</p>}
              </div>
            ) : (
              <Input
                label="Ticket limit"
                type="number"
                min="1"
                step="1"
                value={capacity}
                onChange={(e) => setCapacity(e.target.value)}
                placeholder="Unlimited"
                hint={isEdit && seatsSold !== undefined ? `Already sold: ${seatsSold}` : undefined}
                warning={isEdit && seatsSold !== undefined && capacity.trim() !== '' && Number(capacity) < seatsSold
                  ? `Lower than the ${seatsSold} already sold, so this closes sales. Nobody already booked loses their place.`
                  : undefined}
              />
            )}
            <EventImagePanel
              ref={imagePanelRef}
              eventId={activeEventId}
              onQueueChange={setQueuedImageCount}
              onSquareChange={(url) => setHeroImageUrl(url ?? '')}
            />
            <Textarea
              label="Event Brief"
            error={fieldErrors.brief}
              value={brief}
              onChange={(e) => { setBrief(e.target.value); clearFieldError('brief') } }
              placeholder="Positioning, audience, offers, must-have talking points..."
              rows={4}
            />
          </div>
        </FieldGroup>

        {/* ── Time & Schedule ── */}
        <FieldGroup title="Time & Schedule">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Start time">
              <DateTimePicker
                type="time"
                value={time}
                onChange={setTime}
              />
            </Field>
            <Field label="End time">
              <DateTimePicker
                type="time"
                value={endTime}
                onChange={setEndTime}
              />
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label="Doors time">
              <DateTimePicker
                type="time"
                value={doorsTime}
                onChange={setDoorsTime}
              />
            </Field>
            <Field label="Last entry time">
              <DateTimePicker
                type="time"
                value={lastEntryTime}
                onChange={setLastEntryTime}
              />
            </Field>
            <Input
              label="Duration (mins)"
              type="number"
              value={durationMinutes}
              onChange={(e) => setDurationMinutes(e.target.value)}
              placeholder="e.g. 180"
            />
          </div>
        </FieldGroup>

        {/* ── Performer ── */}
        <FieldGroup title="Performer">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Performer Name"
              value={performerName}
              onChange={(e) => setPerformerName(e.target.value)}
              placeholder="e.g. DJ John, The Blues Band"
            />
            <Select
              label="Performer Type"
              options={PERFORMER_TYPE_OPTIONS}
              value={performerType}
              onChange={(e) => setPerformerType(e.target.value)}
            />
          </div>
        </FieldGroup>

        {/* ── Pricing & Booking ── */}
        <FieldGroup title="Pricing & Booking">
          {existingPaid && event ? (
            <Alert tone="info" role="status" title="Paid Event">
              <p>Ticket prices, online discounts and guest questions are managed together in Tickets.</p>
              <Link className="mt-2 inline-block rounded-sm font-semibold text-primary underline focus-visible:outline-hidden focus-visible:shadow-ring" href={`/events/${event.id}?tab=tickets`} onClick={onClose}>Manage tickets and guest questions</Link>
            </Alert>
          ) : (
            <div className="space-y-3">
              <Select label="Entry" value={paymentMode === 'free' ? 'free' : 'paid'} options={[{ value: 'free', label: 'Free entry' }, { value: 'paid', label: 'Paid tickets' }]} onChange={e => {
                const free = e.target.value === 'free'
                setPaymentMode(free ? 'free' : 'cash_only')
                setIsFree(free)
                if (free) setPrice('0')
              }} />
              {paymentMode !== 'free' && <>
                <Input label="Standard ticket price (£)" type="number" min="0.01" step="0.01" value={price} onChange={e => setPrice(e.target.value)} />
                <p className="text-sm text-text-muted">Save the event, then open Tickets to set up online payment, discounts and questions for each guest.</p>
              </>}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Select
              label="Booking Mode"
              options={event?.booking_mode === 'mixed' ? [...BOOKING_MODE_OPTIONS, { value: 'mixed', label: 'Mixed (existing event)' }] : BOOKING_MODE_OPTIONS}
              value={bookingMode}
              onChange={(e) => setBookingMode(e.target.value)}
            />
          </div>
          <Input
            label="External Booking URL"
            value={bookingUrl}
            onChange={(e) => setBookingUrl(e.target.value)}
            placeholder="https://example.com/book"
          />
          <div className="flex flex-col gap-3">
            <Switch
              label="Accept bookings"
              checked={bookingsEnabled}
              onChange={setBookingsEnabled}
            />
            {/* BK-035, D11: the switch now applies to text replies as well as the website. */}
            <p className="text-sm text-text-muted">When off, the website hides the booking form and text replies cannot book. Staff can still add bookings.</p>
            <div className="flex flex-col gap-1">
              <Switch
                label="Promotional SMS"
                checked={promoSmsEnabled}
                onChange={setPromoSmsEnabled}
              />
              {/* BK-169: say what the switch reaches. Booking messages and the day-before
                  reminder are service messages and go out either way (owner decision D14). */}
              <p className="text-sm text-text-muted">
                Also stops the review request the morning after. Booking messages and the day-before reminder still go out.
              </p>
            </div>
          </div>
          {/* BK-187: what the website tells guests while bookings are off. A paid night must not
              read as "just turn up", so staff are pointed at Ticket sales close instead. */}
          {!bookingsEnabled && (
            (existingPaid || paymentMode !== 'free') ? (
              <Alert tone="warning" role="status" title="Online booking is closed">
                <p>On a paid night the website tells guests online booking is closed and to call to check availability. To stop online sales at a set time, use Ticket sales close below instead.</p>
              </Alert>
            ) : (
              <p className="text-sm text-text-muted">The website tells guests no booking is needed for this event and to just turn up.</p>
            )
          )}
          <Input
            type="datetime-local"
            label="Ticket sales close"
            value={bookingCutoffAt}
            onChange={(e) => setBookingCutoffAt(e.target.value)}
            hint="Online ticket sales stop at this time. Staff can still add bookings after it. Leave blank to keep sales open until the event starts."
          />
        </FieldGroup>

        {/* ── Checklist: the switch for every event, the tasks for existing ones ── */}
        <FieldGroup title="Checklist">
          <Select
            label="Marketing checklist"
            options={[
              { value: '', label: `Follow the category (${categoryChecklistEnabled ? 'on' : 'off'})` },
              { value: 'true', label: 'On for this event' },
              { value: 'false', label: 'Off for this event' },
            ]}
            value={checklistSetting}
            onChange={(e) => setChecklistSetting(e.target.value)}
          />
          {!checklistOn ? (
            <p className="text-sm text-text-muted">No marketing tasks or overdue reminders for this event.</p>
          ) : !isEdit ? null : checklistLoading ? (
            <PageLoading inline label="Loading checklist" className="py-4" />
          ) : checklistItems.length === 0 ? (
            <Empty size="sm" title="No checklist items" description="If you have just switched it on, save the event to see the tasks." />
          ) : (
            <div className="flex flex-col gap-2">
              {checklistItems.map((item) => (
                <Checkbox
                  key={item.key}
                  label={item.label}
                  checked={item.completed}
                  onChange={() => handleToggleChecklist(item.key, item.completed)}
                />
              ))}
            </div>
          )}
        </FieldGroup>

        {/* ── Keyword Strategy ── */}
        <KeywordStrategyCard
          primaryKeywords={primaryKeywords}
          secondaryKeywords={secondaryKeywords}
          localSeoKeywords={localSeoKeywords}
          focusSuggestion={suggestFocusPhrase(name)}
          onPrimaryChange={setPrimaryKeywords}
          onSecondaryChange={setSecondaryKeywords}
          onLocalChange={setLocalSeoKeywords}
        />

        {/* ── SEO & Content ── */}
        <FieldGroup title="SEO & Content">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-text-muted">
              Generate optimised copy from your event details and brief.
            </p>
            <Button
              variant="secondary"
              size="sm"
              onClick={handleGenerateSeo}
              loading={aiLoading}
              icon={<Icon name="edit" size={14} />}
            >
              Generate All
            </Button>
          </div>

          {/* Generation phase feedback */}
          {aiLoading && generationPhase && (
            <div className="flex items-center gap-2 text-sm text-text-muted">
              <Spinner size="sm" />
              <span>
                {generationPhase === 'checking' && 'Checking event details…'}
                {generationPhase === 'drafting' && 'Drafting SEO copy…'}
                {elapsedSeconds >= 10 && ` (${elapsedSeconds}s)`}
              </span>
              {elapsedSeconds >= 30 && (
                <span className="text-warning-fg">Still working…</span>
              )}
            </div>
          )}

          {/* Preflight issues */}
          {preflightIssues.length > 0 && !aiLoading && (
            <div className="space-y-1">
              {preflightIssues.map((issue, i) => (
                <p key={i} className={`text-xs ${eventPreflightIssueTextClass(issue.type)}`}>
                  {issue.type === 'error' ? '✗ ' : '⚠ '}{issue.message}
                </p>
              ))}
            </div>
          )}

          {/* Meta & URL */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="URL Slug"
              error={fieldErrors.slug}
              warning={addressIsLive && event?.slug && slug !== event.slug
                ? 'This page is live. Changing its address moves it; the old address redirects, but links already shared will take the long way round.'
                : undefined}
              hint={addressIsLive ? 'This page is live, so Generate leaves its address alone.' : undefined}
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
              placeholder="event-name-2024-01-01"
            />
            <Input
              label={`Meta Title (${metaTitle.length}/${EVENT_SEO_LIMITS.metaTitleChars.max})`}
              error={fieldErrors.meta_title}
              warning={metaTitleWarning}
              hint="A short name for the night, with no date. The website adds the date."
              value={metaTitle}
              onChange={(e) => { setMetaTitle(e.target.value); clearFieldError('meta_title') } }
              placeholder="Christmas Music Bingo"
            />
          </div>
          {name.trim() && date && (
            <div className="rounded-default border border-border bg-surface-2 px-3 py-2 text-xs text-text-muted" data-testid="website-title-preview">
              <p className="font-semibold text-text">What the website will show in search</p>
              <p>While on sale: {titlePreviewOnSale} | The Anchor</p>
              <p>After the night: {titlePreviewAfter} | The Anchor</p>
            </div>
          )}
          <Textarea
            label={`Meta Description (${metaDescription.length}/${EVENT_SEO_LIMITS.metaDescriptionChars.max})`}
            error={fieldErrors.meta_description}
            value={metaDescription}
            onChange={(e) => { setMetaDescription(e.target.value); clearFieldError('meta_description') } }
            rows={2}
            placeholder="SEO page description"
          />

          {/* Content */}
          <Textarea
            label="Short Description"
            error={fieldErrors.short_description}
            value={shortDescription}
            onChange={(e) => { setShortDescription(e.target.value); clearFieldError('short_description') } }
            rows={2}
            placeholder="Brief description for listings"
          />
          <Textarea
            label="Long Description"
            error={fieldErrors.long_description}
            value={longDescription}
            onChange={(e) => { setLongDescription(e.target.value); clearFieldError('long_description') } }
            rows={4}
            placeholder="Detailed description for the event page"
          />
          <Textarea
            label="Highlights"
            error={fieldErrors.highlights}
            value={highlights}
            onChange={(e) => { setHighlights(e.target.value); clearFieldError('highlights') } }
            rows={4}
            placeholder={'Two rounds of festive music bingo\nHosted by Nikki\nExtra points for Christmas jumpers'}
            hint={`One per line, ${EVENT_SEO_LIMITS.highlightsCount.min} to ${EVENT_SEO_LIMITS.highlightsCount.max} of them`}
          />

          {/* Image & accessibility */}
          <Input
            label="Image Alt Text"
            error={fieldErrors.image_alt_text}
            value={imageAltText}
            onChange={(e) => { setImageAltText(e.target.value); clearFieldError('image_alt_text') } }
            placeholder="Descriptive alt text for the event image"
          />
          <Textarea
            label="Cancellation Policy"
            error={cancellationPolicy.trim().length > 300 ? `Use 300 characters or fewer (${cancellationPolicy.trim().length} entered).` : fieldErrors.cancellation_policy}
            hint={`${cancellationPolicy.trim().length}/300 characters`}
            value={cancellationPolicy}
            onChange={(e) => { setCancellationPolicy(e.target.value); clearFieldError('cancellation_policy') } }
            rows={2}
            placeholder="Cancellation and refund policy..."
          />
          <Textarea
            label="Accessibility Notes"
            error={accessibilityNotes.trim().length > ACCESSIBILITY_NOTES_MAX_LENGTH ? `Use ${ACCESSIBILITY_NOTES_MAX_LENGTH} characters or fewer (${accessibilityNotes.trim().length} entered).` : fieldErrors.accessibility_notes}
            hint={`${accessibilityNotes.trim().length}/${ACCESSIBILITY_NOTES_MAX_LENGTH} characters`}
            value={accessibilityNotes}
            onChange={(e) => { setAccessibilityNotes(e.target.value); clearFieldError('accessibility_notes') } }
            rows={2}
            placeholder="Wheelchair access, hearing loop, accessible parking..."
          />

          {/* FAQs */}
          <FaqEditor
            faqs={faqs}
            onChange={setFaqs}
            onModified={() => setFaqsModified(true)}
          />

          {/* SEO Health Score, shown when SEO content exists */}
          {(metaTitle || metaDescription || longDescription) && (
            <div>
              <SeoHealthIndicator
                date={date || null}
                metaTitle={metaTitle}
                metaDescription={metaDescription}
                shortDescription={shortDescription}
                longDescription={longDescription}
                slug={slug}
                highlights={splitHighlights(highlights)}
                primaryKeywords={parseKeywords(primaryKeywords)}
                secondaryKeywords={parseKeywords(secondaryKeywords)}
                localSeoKeywords={parseKeywords(localSeoKeywords)}
                imageAltText={imageAltText}
                faqs={faqs}
              />
            </div>
          )}
        </FieldGroup>

        {/* ── Cancel or postpone, only for existing events (BK-026, D8) ── */}
        {isEdit && activeEventId && (
          <FieldGroup title="Cancel or Postpone">
            <EventLifecycleActions
              eventId={activeEventId}
              status={event?.event_status ?? 'scheduled'}
              // Close the drawer: its form still holds the old status, and saving it would undo
              // the cancellation or postponement.
              onChanged={() => { onSave(); router.refresh(); onClose() }}
            />
          </FieldGroup>
        )}

        {/* ── Footer actions ── */}
        <FormFooter className="border-t border-border pt-4">
          <Button variant="secondary" onClick={requestClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="primary" onClick={handleSave} loading={isPending}>
            {isEdit ? 'Save Changes' : 'Create Event'}
          </Button>
        </FormFooter>
      </div>

      <ConfirmDialog
        open={changeConfirmation !== null}
        onClose={() => setChangeConfirmation(null)}
        onConfirm={() => {
          setChangeConfirmation(null)
          startTransition(() => submit(true))
        }}
        title="Confirm Changes for Booked Guests"
        message={<div className="space-y-2">{(changeConfirmation ?? []).map((line) => <p key={line}>{line}</p>)}</div>}
        confirmLabel="Confirm and Save"
        cancelLabel="Keep Editing"
        tone="primary"
      />

      {/* Rendered inside the drawer so it stacks above it as a nested dialog. */}
      <ConfirmDialog
        open={confirmCloseOpen}
        onClose={() => setConfirmCloseOpen(false)}
        onConfirm={() => {
          setConfirmCloseOpen(false)
          onClose()
        }}
        title="Close Without Uploading"
        message={`${queuedImageCount} ${queuedImageNoun} ${queuedImageCount === 1 ? 'has' : 'have'} not been uploaded yet. Close and lose ${queuedImageCount === 1 ? 'it' : 'them'}?`}
        confirmLabel="Close and Discard"
        cancelLabel="Keep Editing"
        tone="danger"
      />
    </Drawer>
  )
}

/* ── A titled part of the drawer's form: an h3 under the drawer's title, so screen reader
      users can jump between the parts of a long form. ── */
function FieldGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="min-w-0 space-y-3">
      <SubHeading as="h3">{title}</SubHeading>
      {children}
    </section>
  )
}
