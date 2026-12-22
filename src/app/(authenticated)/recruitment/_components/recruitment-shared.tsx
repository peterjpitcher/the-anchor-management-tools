'use client'

import { useEffect, useState } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Checkbox,
  ConfirmDialog,
  Drawer,
  Dropdown,
  DropdownItem,
  Empty,
  Field,
  Fieldset,
  FormFooter,
  Input,
  Modal,
  PageLayout,
  PageLoading,
  SearchInput,
  Select,
  Spinner,
  Stat,
  StatGrid,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TablePagination,
  TableRow,
  Tabs,
  Textarea,
  Icon,
  toast,
  type IconName,
} from '@/ds'
import type { RecruitmentCandidate } from '@/types/recruitment'
import { displayName } from '@/lib/employees/display-name'
import { formatAvailabilityAnswer } from '@/lib/recruitment/answers'
import { messageDeliveryStatusLabel, messageDeliveryStatusTone } from '@/lib/messages/status-ui'
import {
  RECRUITMENT_APPOINTMENT_STATUS_TONE,
  RECRUITMENT_FLAG_TONE,
  RECRUITMENT_SCORE_LABEL,
  RECRUITMENT_SCORE_ROW_CLASS,
  RECRUITMENT_SCORE_TONE,
  RECRUITMENT_STAGE_TONE,
  RECRUITMENT_TEMPLATE_TONE,
  recruitmentCvStatusTone,
  recruitmentRightToWorkTone,
  recruitmentScoreBand,
} from '../_shared/status-ui'
import { RECRUITMENT_LAYOUT } from '../_shared/layout'
import { formatDateTimeInLondon, getTodayIsoDate } from '@/lib/dateUtils'
import { RecruitmentOfferPanel } from '@/components/features/signing/RecruitmentOfferPanel'

/*
 * Helpers, constants and small form components shared by the recruitment dashboard and the
 * panels split out of it.
 */

export type Props = {
  initialData: any
  permissions: {
    canCreate: boolean
    canEdit: boolean
    canManage: boolean
    canSend: boolean
    canDelete: boolean
    canExport?: boolean
    /** Erasing a candidate is for super admins only (the server refuses anyone else). */
    isSuperAdmin?: boolean
  }
}

/** What the signed-in user may do on the recruitment dashboard. */
export type DashboardPermissions = Props['permissions']

export const statusOptions = [
  'new',
  'ai_screened',
  'shortlisted',
  'interview_invited',
  'interview_scheduled',
  'interviewed',
  'trial_offered',
  'trial_scheduled',
  'trial_completed',
  'offered',
  'hired',
  'talent_pool',
  'rejected',
  'withdrawn',
  'on_hold',
]

export const completedApplicationStatuses = new Set([
  'hired',
  'talent_pool',
  'rejected',
  'withdrawn',
  'declined_duplicate',
])

export const pipelineStatusOrder = statusOptions.filter(status => !completedApplicationStatuses.has(status))

export const DECISION_CONFIG: Record<'reject'|'offer'|'decline_duplicate'|'withdraw'|'hold', { confirm: string; template: 'rejection'|'offer'|'already_considered' | null; danger?: boolean }> = {
  reject: { confirm: 'Reject Candidate', template: 'rejection', danger: true },
  offer: { confirm: 'Make Offer', template: 'offer' },
  decline_duplicate: { confirm: 'Decline (Already Considered)', template: 'already_considered' },
  withdraw: { confirm: 'Mark Withdrawn', template: null },
  hold: { confirm: 'Put on Hold', template: null },
}

/** Small words stay lower case inside a Title Case label ("Put on Hold", "Back to Roles"). */
const TITLE_CASE_SMALL_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with'])

/** A stored value such as "trial_completed" as a Title Case label ("Trial Completed"). */
export function titleCase(value: string | null | undefined): string {
  return String(value ?? '')
    .replaceAll('_', ' ')
    .split(' ')
    .filter(Boolean)
    .map((word, index) => (
      index > 0 && TITLE_CASE_SMALL_WORDS.has(word.toLowerCase())
        ? word.toLowerCase()
        : word.charAt(0).toUpperCase() + word.slice(1)
    ))
    .join(' ')
}

/** "Mark Trial Completed" back to "Mark trial completed", for the notes the action bar saves. */
function sentenceCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase()
}

/** The small uppercase label over a group of facts, matching the DS field labels. */
export const SUB_LABEL = 'text-xs font-medium uppercase tracking-wider text-text-muted'
const DECISION_STATUSES = ['rejected', 'offered', 'declined_duplicate', 'withdrawn', 'on_hold']

export const DEFAULT_SLOT_DURATION_MS = 2 * 60 * 60 * 1000
const HOUR_OPTIONS = Array.from({ length: 24 }, (_, index) => ({
  value: String(index).padStart(2, '0'),
  label: `${index % 12 || 12}${index < 12 ? 'am' : 'pm'}`,
}))
const MINUTE_OPTIONS = ['00', '15', '30', '45']

export type SlotDateTimeParts = {
  date: string
  hour: string
  minute: string
}

export const emptySlotDateTime: SlotDateTimeParts = { date: '', hour: '', minute: '' }

/**
 * Named after the question each tab answers, not after the shape of the data it
 * holds. "Who is this person", "where are we up to", "what did we say to them",
 * "what do we think". Actions live in the drawer's action bar, not in a tab.
 */
export const DRAWER_TABS = [
  { id: 'candidate', label: 'Candidate' },
  { id: 'progress', label: 'Progress' },
  { id: 'messages', label: 'Messages' },
  { id: 'notes', label: 'Notes' },
] as const

const DASHBOARD_TABS = ['pipeline', 'applications', 'postings', 'schedule', 'talent', 'templates', 'communications'] as const
export type DashboardTab = (typeof DASHBOARD_TABS)[number]

/** The icon beside each figure in the action-item row, by item id. */
export const ACTION_ITEM_ICONS: Record<string, IconName> = {
  new: 'fileText',
  fast_track: 'checkCircle',
  manual_review: 'alertTriangle',
  awaiting_booking: 'mail',
  appointments: 'clock',
}

export type DrawerTab = (typeof DRAWER_TABS)[number]['id']

export function calendarSyncLabel(status: string | null | undefined) {
  switch (status) {
    case 'synced':
      return 'synced'
    case 'ics_fallback':
      return 'email invite only'
    case 'failed':
      return 'sync failed'
    case 'pending':
      return 'syncing…'
    default:
      return status || 'not synced'
  }
}

export function rtwLabel(status: string | null | undefined) {
  switch (status) {
    case 'verified':
      return 'verified'
    case 'pending':
      return 'pending'
    case 'failed':
      return 'failed'
    default:
      return 'not checked'
  }
}

export function formatDateTime(value: string | null | undefined) {
  if (!value) return 'Not set'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Not set'
  return formatDateTimeInLondon(date, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
}

export function formatSlotDateTime(value: string | null | undefined) {
  if (!value) return 'Not set'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Not set'
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/London',
  }).format(date)
}

function formatTimeOnly(value: string | null | undefined) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/London',
  }).format(date)
}

// Builds a slot option label: London-pinned start, end time, and location, so two
// same-day slots of different lengths are distinguishable in the dropdown.
export function formatSlotOptionLabel(slot: { starts_at: string; ends_at?: string | null; location?: string | null }) {
  const end = formatTimeOnly(slot.ends_at)
  const window = end ? `${formatSlotDateTime(slot.starts_at)}–${end}` : formatSlotDateTime(slot.starts_at)
  return `${window} · ${slot.location || 'The Anchor'}`
}


export function toTime(value: string | null | undefined): number {
  if (!value) return 0
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? 0 : time
}

export function candidateName(candidate: any) {
  return [candidate?.first_name, candidate?.last_name].filter(Boolean).join(' ') || candidate?.email || 'Candidate'
}

export function roleTitle(application: any) {
  return application?.job_posting?.title || 'Talent pool'
}

export function scoreTone(score: number | null | undefined) {
  return RECRUITMENT_SCORE_TONE[recruitmentScoreBand(score)]
}

function scoreLabel(score: number | null | undefined) {
  return RECRUITMENT_SCORE_LABEL[recruitmentScoreBand(score)]
}

export function scoreText(score: number | null | undefined) {
  return typeof score === 'number' ? `${scoreLabel(score)} ${score}` : scoreLabel(score)
}

export function statusLabel(status: string | null | undefined) {
  return status ? status.replaceAll('_', ' ') : 'unknown'
}

export function recruitmentNextActionHint(status: string, interviewInviteSent: boolean) {
  switch (status) {
    case 'new':
    case 'ai_screened':
      return 'Review, then shortlist, reject, or send an interview booking link.'
    case 'shortlisted':
      return interviewInviteSent ? 'Interview invite has been sent. Wait for booking or resend only if needed.' : 'Send an interview booking link when ready.'
    case 'interview_invited':
      return 'Waiting for the candidate to book an interview. Resend the link only if needed.'
    case 'interview_scheduled':
      return 'After the interview, mark them interviewed.'
    case 'interviewed':
      return 'Book a trial shift around the rota, make an offer, or reject.'
    case 'trial_offered':
      return 'Book the trial shift around the rota. They get the time, what to wear and a calendar invite.'
    case 'trial_scheduled':
      return 'After the trial, mark it completed.'
    case 'trial_completed':
      return 'Decide whether to make an offer or reject.'
    case 'offered':
      return 'Create the employee invite when they accept.'
    case 'hired':
      return 'Candidate is hired.'
    case 'rejected':
      return 'Candidate has been rejected.'
    case 'withdrawn':
      return 'Candidate has withdrawn.'
    default:
      return 'Use the next action that matches the latest candidate conversation.'
  }
}

/**
 * One thing a member of staff can do to a candidate from the drawer's action bar.
 * The bar is stage-driven: `drawerStageActions` returns them in priority order and
 * the first two are promoted to primary and secondary, the rest fall into the
 * overflow menu. Everything is derived from the application's status so the next
 * step is always on screen, whichever tab is open.
 */
export type DrawerActionSpec =
  | { kind: 'status'; label: string; status: string; note: string }
  | { kind: 'decision'; label: string; decision: 'reject' | 'offer' | 'decline_duplicate' | 'withdraw' | 'hold'; danger?: boolean }
  | { kind: 'booking'; label: string; bookingType: 'interview' | 'trial_shift' }
  | { kind: 'goto'; label: string; tab: DrawerTab }
  | { kind: 'hire'; label: string }

type DrawerStageContext = {
  status: string
  canEdit: boolean
  canManage: boolean
  canSendInterviewLink: boolean
  canScheduleInterview: boolean
  canScheduleTrial: boolean
  interviewInviteSent: boolean
  canCreateEmployeeInvite: boolean
}

export function drawerStageActions(ctx: DrawerStageContext): DrawerActionSpec[] {
  const reject: DrawerActionSpec | false = ctx.canEdit && { kind: 'decision', label: 'Reject', decision: 'reject', danger: true }
  const offer: DrawerActionSpec | false = ctx.canManage && { kind: 'decision', label: 'Make Offer', decision: 'offer' }
  const interviewLink: DrawerActionSpec | false = ctx.canSendInterviewLink && {
    kind: 'booking',
    label: ctx.interviewInviteSent ? 'Resend Interview Booking Link' : 'Send Interview Booking Link',
    bookingType: 'interview',
  }
  const bookInterview: DrawerActionSpec | false = ctx.canScheduleInterview && { kind: 'goto', label: 'Book Interview Directly', tab: 'progress' }
  const bookTrial: DrawerActionSpec | false = ctx.canScheduleTrial && { kind: 'goto', label: 'Book Trial Directly', tab: 'progress' }
  // The saved note keeps its original sentence-case wording ("Mark interviewed from the
  // action bar"), whatever the button reads.
  const status = (label: string, next: string): DrawerActionSpec | false => ctx.canEdit && {
    kind: 'status', label, status: next, note: `${sentenceCase(label)} from the action bar`,
  }

  let ordered: Array<DrawerActionSpec | false> = []
  switch (ctx.status) {
    case 'new':
    case 'ai_screened':
      ordered = [status('Shortlist', 'shortlisted'), reject, interviewLink]
      break
    case 'shortlisted':
      ordered = [interviewLink, bookInterview, reject]
      break
    case 'interview_invited':
      ordered = [bookInterview, interviewLink, reject]
      break
    case 'interview_scheduled':
      ordered = [{ kind: 'goto', label: 'Record Interview Outcome', tab: 'progress' }, status('Mark Interviewed', 'interviewed'), reject]
      break
    // Trials are assigned by staff around the rota, never chosen by the candidate,
    // so there is no trial booking link. Scheduling one emails the confirmation.
    case 'interviewed':
      ordered = [bookTrial, offer, reject]
      break
    case 'trial_offered':
      ordered = [bookTrial, reject]
      break
    case 'trial_scheduled':
      ordered = [{ kind: 'goto', label: 'Record Trial Outcome', tab: 'progress' }, status('Mark Trial Completed', 'trial_completed'), reject]
      break
    case 'trial_completed':
      ordered = [offer, reject]
      break
    case 'offered':
      ordered = [
        ctx.canCreateEmployeeInvite && { kind: 'hire', label: 'Create Employee Invite' },
        status('Mark Hired', 'hired'),
      ]
      break
    case 'hired':
      ordered = []
      break
    case 'on_hold':
      ordered = [status('Reopen as Shortlisted', 'shortlisted'), reject]
      break
    case 'talent_pool':
      ordered = [status('Reopen as Shortlisted', 'shortlisted')]
      break
    case 'rejected':
    case 'withdrawn':
    case 'declined_duplicate':
      ordered = [status('Reopen as Shortlisted', 'shortlisted')]
      break
    default:
      ordered = [interviewLink, reject]
      break
  }
  return ordered.filter(Boolean) as DrawerActionSpec[]
}

export function scoreRowClass(score: number | null | undefined) {
  return RECRUITMENT_SCORE_ROW_CLASS[recruitmentScoreBand(score)]
}

export function textList(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) return '-'
  return value.map(item => String(item)).join(', ')
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => String(item).trim()).filter(Boolean)
}

function extractedDataError(candidate: any): string | null {
  const data = candidate?.extracted_data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const value = (data as { extraction_error?: unknown }).extraction_error
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function extractedProfile(candidate: any): Record<string, unknown> | null {
  const data = candidate?.extracted_data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if ('extraction_error' in data) return null
  return data as Record<string, unknown>
}

export function profileArray(candidate: any, key: string): string[] {
  const profile = extractedProfile(candidate)
  return asStringArray(profile?.[key])
}

export function profileSummary(candidate: any): string | null {
  const profile = extractedProfile(candidate)
  const summary = candidate?.cv_summary ?? profile?.experience_summary
  return typeof summary === 'string' && summary.trim() ? summary.trim() : null
}

export function roleFitSummary(candidate: any): string {
  const roleFit = extractedProfile(candidate)?.role_fit
  if (!roleFit || typeof roleFit !== 'object' || Array.isArray(roleFit)) return '-'

  return Object.entries(roleFit)
    .filter(([, value]) => value === 'strong' || value === 'possible')
    .map(([role, value]) => `${role.replaceAll('_', ' ')}: ${String(value)}`)
    .join(', ') || '-'
}

export function cvExtractionMessage(candidate: any): string | null {
  if (!candidate?.cv_file_path) return null
  const status = candidate.cv_extraction_status
  const error = extractedDataError(candidate)

  if (status === 'done' && !error) return null
  if (status === 'no_cv') return null
  if (status === 'pending') return 'CV extraction is still pending.'
  if (status === 'unsupported' || status === 'failed') {
    const detail = String(error ?? status).replace(/\.+$/, '')
    return `CV text extraction failed: ${detail}. Add details manually or upload a clearer PDF, DOC, DOCX, TXT, RTF or ODT CV.`
  }
  if (error) return `CV AI extraction failed: ${error}`
  return null
}

export function todayLocalDateTime(value: string | null | undefined) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60 * 1000)
  return local.toISOString().slice(0, 16)
}

function dateTimeLocalToParts(value: string | null | undefined): SlotDateTimeParts {
  const localValue = todayLocalDateTime(value)
  if (!localValue) return emptySlotDateTime
  const [date, time] = localValue.split('T')
  const [hour, minute] = (time ?? '').split(':')
  return { date: date ?? '', hour: hour ?? '', minute: minute ?? '' }
}

function partsToDateTimeLocal(value: SlotDateTimeParts) {
  if (!value.date || !value.hour || !value.minute) return ''
  return `${value.date}T${value.hour}:${value.minute}`
}

export function addDurationToDateTimeParts(value: SlotDateTimeParts, durationMs: number) {
  const localValue = partsToDateTimeLocal(value)
  if (!localValue) return emptySlotDateTime
  const date = new Date(localValue)
  if (Number.isNaN(date.getTime())) return emptySlotDateTime
  return dateTimeLocalToParts(new Date(date.getTime() + durationMs).toISOString())
}

export function dateInputValue(value: string | null | undefined) {
  return value ? value.slice(0, 10) : ''
}

export function formatDateOnly(value: string | null | undefined) {
  if (!value) return 'Not set'
  const date = new Date(`${value.slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(date.getTime())) return 'Not set'
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeZone: 'Europe/London',
  }).format(date)
}

function isPastClosingDate(value: string | null | undefined) {
  if (!value) return false
  return value.slice(0, 10) < getTodayIsoDate()
}

export function postingVisibilityText(posting: any) {
  if (isPastClosingDate(posting.application_closing_date)) return 'Expired'
  return posting.is_public ? 'Public' : 'Private'
}

export function SlotDateTimeInput({
  label,
  name,
  initialValue,
  value,
  onChange,
}: {
  label: string
  name: string
  initialValue?: string | null
  value?: SlotDateTimeParts
  onChange?: (value: SlotDateTimeParts) => void
}) {
  const [internalValue, setInternalValue] = useState(() => dateTimeLocalToParts(initialValue))
  const currentValue = value ?? internalValue

  useEffect(() => {
    if (!value) setInternalValue(dateTimeLocalToParts(initialValue))
  }, [initialValue, value])

  function update(part: keyof SlotDateTimeParts, nextValue: string) {
    const next = { ...currentValue, [part]: nextValue }
    if (onChange) {
      onChange(next)
    } else {
      setInternalValue(next)
    }
  }

  // Three controls read as one field: the Fieldset's legend names the group, each control its own.
  return (
    <Fieldset legend={label}>
      <input type="hidden" name={name} value={partsToDateTimeLocal(currentValue)} />
      <div className="grid grid-cols-[minmax(0,1fr)_86px_86px] gap-2">
        <Input
          aria-label={`${label} date`}
          type="date"
          value={currentValue.date}
          onChange={(event) => update('date', event.currentTarget.value)}
          required
        />
        <Select
          aria-label={`${label} hour`}
          value={currentValue.hour}
          onChange={(event) => update('hour', event.currentTarget.value)}
          required
        >
          <option value="" disabled>Hour</option>
          {HOUR_OPTIONS.map((hour) => (
            <option key={hour.value} value={hour.value}>{hour.label}</option>
          ))}
        </Select>
        <Select
          aria-label={`${label} minute`}
          value={currentValue.minute}
          onChange={(event) => update('minute', event.currentTarget.value)}
          required
        >
          <option value="" disabled>Minute</option>
          {MINUTE_OPTIONS.map((minute) => (
            <option key={minute} value={minute}>{minute}</option>
          ))}
        </Select>
      </div>
    </Fieldset>
  )
}

export function ActionStateMessage({ state }: { state: any }) {
  if (!state) return null
  return (
    <p className={`text-xs ${state.success ? 'text-success-fg' : 'text-danger-fg'}`}>
      {state.success ? state.message || 'Saved.' : state.error}
    </p>
  )
}

export function SubmitButton({
  children,
  variant = 'primary',
  disabled = false,
  form,
  loading,
}: {
  children: React.ReactNode
  variant?: 'primary' | 'secondary' | 'danger'
  disabled?: boolean
  /** The id of the form it submits, when it sits outside it (a Modal footer). */
  form?: string
  loading?: boolean
}) {
  return (
    <Button type="submit" size="sm" variant={variant} disabled={disabled} form={form} loading={loading}>
      {children}
    </Button>
  )
}

/** `warning`: it was done, but staff must read this (the hire's welcome email may have gone). */
type RecruitmentActionResult = { success?: boolean; message?: string; error?: string; warning?: string } | null | void
export type RecruitmentFormAction = (formData: FormData) => Promise<RecruitmentActionResult>

export function ActionFeedbackForm({
  action,
  children,
  className,
  id,
  confirmTitle,
  confirmMessage,
  confirmLabel = 'Confirm',
  cancelLabel,
  confirmTone = 'primary',
  successMessage = 'Done.',
  onSuccess,
  onPendingChange,
}: {
  action: RecruitmentFormAction
  children: React.ReactNode
  className?: string
  /** Lets a submit button outside the form (a Modal footer) submit it with `form={id}`. */
  id?: string
  confirmTitle?: string
  confirmMessage?: string
  /** The confirm button's words: "Delete" for a delete, "Cancel <Thing>" for a cancellation. */
  confirmLabel?: string
  /** The dismiss button's words, "Keep <Thing>" beside a "Cancel <Thing>" confirm. */
  cancelLabel?: string
  /** The confirm button's colour: danger only for destructive actions (cancel, delete, erase). */
  confirmTone?: 'primary' | 'danger'
  successMessage?: string
  onSuccess?: () => void
  /** For a submit button outside the form, which the form's disabled fieldset cannot reach. */
  onPendingChange?: (pending: boolean) => void
}) {
  const [pending, setPending] = useState(false)
  const [state, setState] = useState<{ success?: string; error?: string } | null>(null)
  const [confirmData, setConfirmData] = useState<FormData | null>(null)

  function changePending(next: boolean): void {
    setPending(next)
    onPendingChange?.(next)
  }

  async function run(formData: FormData): Promise<void> {
    changePending(true)
    setState(null)
    try {
      const result = await action(formData)
      if (result && 'error' in result && result.error) {
        setState({ error: result.error })
        return
      }
      // Done, but not cleanly: onSuccess may close the dialog this form sits in, which would
      // take a message under the form with it, so the warning goes in a toast that outlives it.
      if (result && 'warning' in result && result.warning) {
        toast.warning(result.warning, { duration: 10000 })
        onSuccess?.()
        return
      }
      setState({ success: result && 'message' in result && result.message ? result.message : successMessage })
      onSuccess?.()
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : 'Action failed.' })
    } finally {
      changePending(false)
    }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    // A submit button outside the form is not disabled by the fieldset, so a second press
    // while the first is still running is ignored here.
    if (pending) return
    const formData = new FormData(event.currentTarget)
    if (confirmMessage) {
      setConfirmData(formData)
      return
    }
    void run(formData)
  }

  return (
    <>
      <form id={id} onSubmit={handleSubmit} className={className}>
        {/* Disable all controls while the action is in flight to prevent double-submit.
            display:contents keeps the fieldset out of the layout so the form's own
            flex/grid classes still apply to the children. */}
        <fieldset disabled={pending} className="contents">
          {children}
        </fieldset>
        {pending && <p className="flex items-center gap-1.5 text-xs text-text-muted"><Spinner size="sm" />Working…</p>}
        {state?.error && <p className="text-xs text-danger-fg">{state.error}</p>}
        {state?.success && <p className="text-xs text-success-fg">{state.success}</p>}
      </form>
      <ConfirmDialog
        open={Boolean(confirmData)}
        onClose={() => setConfirmData(null)}
        onConfirm={async () => {
          if (!confirmData) return
          await run(confirmData)
          setConfirmData(null)
        }}
        title={confirmTitle ?? 'Confirm Action'}
        message={confirmMessage}
        confirmLabel={confirmLabel}
        cancelLabel={cancelLabel}
        tone={confirmTone}
      />
    </>
  )
}
