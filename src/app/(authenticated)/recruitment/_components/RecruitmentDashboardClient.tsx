'use client'

import { useActionState, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import dynamic from 'next/dynamic'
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
  addRecruitmentCandidateNoteAction,
  archiveRecruitmentApplicationAction,
  archiveRecruitmentAppointmentAction,
  bulkRecruitmentApplicationsAction,
  cancelRecruitmentAppointmentAction,
  cancelRecruitmentSlotAction,
  createManualRecruitmentApplicationAction,
  createRecruitmentPostingAction,
  createRecruitmentSlotAction,
  decideRecruitmentApplicationAction,
  draftRecruitmentEmailAction,
  duplicateRecruitmentPostingAction,
  eraseRecruitmentCandidateAction,
  exportRecruitmentApplicationsCsvAction,
  getRecruitmentCandidates,
  getRecruitmentCandidateTrailAction,
  getRecruitmentCvUrlAction,
  issueRecruitmentBookingInviteAction,
  inviteRecruitmentCandidateAsEmployeeAction,
  matchRecruitmentCandidateAction,
  previewRecruitmentDecisionEmailAction,
  recordRecruitmentScorecardAction,
  recordRecruitmentAppointmentOutcomeAction,
  rescheduleRecruitmentAppointmentAction,
  restoreRecruitmentApplicationAction,
  restoreRecruitmentAppointmentAction,
  restoreRecruitmentSlotAction,
  rescoreRecruitmentApplicationAction,
  retryRecruitmentCommunicationAction,
  retryManualReviewCvsAction,
  retryRecruitmentCvExtractionAction,
  runRecruitmentRetentionAction,
  saveRecruitmentEmailTemplateAction,
  scheduleRecruitmentInterviewForCandidateAction,
  scheduleRecruitmentTrialForCandidateAction,
  sendRecruitmentDecisionEmailAction,
  transitionRecruitmentStatusAction,
  updateRecruitmentCandidateAction,
  updateRecruitmentPostingAction,
  updateRecruitmentSlotAction,
} from '@/app/actions/recruitment'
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
import {
  Props,
  statusOptions,
  completedApplicationStatuses,
  pipelineStatusOrder,
  DECISION_CONFIG,
  titleCase,
  SUB_LABEL,
  DEFAULT_SLOT_DURATION_MS,
  SlotDateTimeParts,
  emptySlotDateTime,
  DRAWER_TABS,
  DashboardTab,
  ACTION_ITEM_ICONS,
  DrawerTab,
  calendarSyncLabel,
  rtwLabel,
  formatDateTime,
  formatSlotDateTime,
  formatSlotOptionLabel,
  toTime,
  candidateName,
  roleTitle,
  scoreTone,
  scoreText,
  statusLabel,
  recruitmentNextActionHint,
  DrawerActionSpec,
  drawerStageActions,
  scoreRowClass,
  textList,
  asStringArray,
  extractedProfile,
  profileArray,
  profileSummary,
  roleFitSummary,
  cvExtractionMessage,
  todayLocalDateTime,
  addDurationToDateTimeParts,
  formatDateOnly,
  postingVisibilityText,
  SlotDateTimeInput,
  ActionStateMessage,
  SubmitButton,
  RecruitmentFormAction,
  ActionFeedbackForm,
} from './recruitment-shared'

// Tabs and overlays split out of this file, loaded only when opened.
const RecruitmentTemplatesTab = dynamic(() => import('./RecruitmentTemplatesTab'), { loading: () => <PageLoading inline /> })
const RecruitmentCommunicationsTab = dynamic(() => import('./RecruitmentCommunicationsTab'), { loading: () => <PageLoading inline /> })
const RecruitmentCommunicationDrawer = dynamic(() => import('./RecruitmentCommunicationDrawer'))
const RecruitmentPostingDrawer = dynamic(() => import('./RecruitmentPostingDrawer'))
const RecruitmentSlotDrawer = dynamic(() => import('./RecruitmentSlotDrawer'))
const RecruitmentAppointmentDrawer = dynamic(() => import('./RecruitmentAppointmentDrawer'))
const RecruitmentTalentDrawer = dynamic(() => import('./RecruitmentTalentDrawer'))

export default function RecruitmentDashboardClient({ initialData, permissions }: Props) {
  const router = useRouter()
  const [postingState, postingAction] = useActionState(createRecruitmentPostingAction, null)
  const [postingUpdateState, postingUpdateAction] = useActionState(updateRecruitmentPostingAction, null)
  const [postingDuplicateState, postingDuplicateAction] = useActionState(duplicateRecruitmentPostingAction, null)
  const [applicationState, applicationAction] = useActionState(createManualRecruitmentApplicationAction, null)
  const [candidateUpdateState, candidateUpdateAction] = useActionState(updateRecruitmentCandidateAction, null)
  const [slotState, slotAction] = useActionState(createRecruitmentSlotAction, null)
  const [slotUpdateState, slotUpdateAction] = useActionState(updateRecruitmentSlotAction, null)
  const [templateState, templateAction] = useActionState(saveRecruitmentEmailTemplateAction, null)
  const [scorecardState, scorecardAction] = useActionState(recordRecruitmentScorecardAction, null)
  const [cvRetryState, cvRetryAction] = useActionState(retryRecruitmentCvExtractionAction, null)
  const [cvBatchState, cvBatchAction] = useActionState(retryManualReviewCvsAction, null)
  const [activeTab, setActiveTab] = useState<DashboardTab>('pipeline')
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('candidate')
  const [decisionDialog, setDecisionDialog] = useState<null | { decision: 'reject'|'offer'|'decline_duplicate'|'withdraw'|'hold' }>(null)
  const [decisionEmail, setDecisionEmail] = useState<{ subject: string; body: string }>({ subject: '', body: '' })
  const [decisionSendEmail, setDecisionSendEmail] = useState(true)
  const [decisionLoadingPreview, setDecisionLoadingPreview] = useState(false)
  const [decisionState, decisionFormAction, decisionPending] = useActionState(decideRecruitmentApplicationAction, null)
  const [hireDialogOpen, setHireDialogOpen] = useState(false)
  const [stageDialogOpen, setStageDialogOpen] = useState(false)
  // Overflow-menu items are plain buttons, not forms, so they share one confirm
  // dialog and one result banner rather than each carrying their own.
  const [pendingBarAction, setPendingBarAction] = useState<null | { title: string; message: string; confirmLabel: string; run: () => Promise<unknown> }>(null)
  const [hirePending, setHirePending] = useState(false)
  const [stagePending, setStagePending] = useState(false)
  const [barActionState, setBarActionState] = useState<null | { success?: string; error?: string }>(null)
  const [barActionPending, setBarActionPending] = useState(false)
  const [candidateTrail, setCandidateTrail] = useState<{ notes: any[]; systemChanges: any[] }>({ notes: [], systemChanges: [] })
  const [addNoteState, addNoteAction] = useActionState(addRecruitmentCandidateNoteAction, null)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [selectedBulkIds, setSelectedBulkIds] = useState<string[]>([])
  const [selectedPostingId, setSelectedPostingId] = useState<string | null>(null)
  const [postingDrawerOpen, setPostingDrawerOpen] = useState(false)
  const [selectedApplicationId, setSelectedApplicationId] = useState<string | null>(null)
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null)
  const [detailDrawerOpen, setDetailDrawerOpen] = useState(false)
  const [selectedSlotId, setSelectedSlotId] = useState<string | null>(null)
  const [slotDrawerOpen, setSlotDrawerOpen] = useState(false)
  const [selectedAppointmentId, setSelectedAppointmentId] = useState<string | null>(null)
  const [appointmentDrawerOpen, setAppointmentDrawerOpen] = useState(false)
  const [selectedCommunicationId, setSelectedCommunicationId] = useState<string | null>(null)
  const [communicationDrawerOpen, setCommunicationDrawerOpen] = useState(false)
  const [selectedTalentCandidateId, setSelectedTalentCandidateId] = useState<string | null>(null)
  const [talentDrawerOpen, setTalentDrawerOpen] = useState(false)
  const [emailDraft, setEmailDraft] = useState<{ type: string; subject: string; body: string; runId?: string | null; error?: string } | null>(null)
  const [emailSendState, setEmailSendState] = useState<{ success: boolean; message?: string; error?: string } | null>(null)
  const [clientMessage, setClientMessage] = useState<string | null>(null)
  const [newSlotStartsAt, setNewSlotStartsAt] = useState<SlotDateTimeParts>(emptySlotDateTime)
  const [newSlotEndsAt, setNewSlotEndsAt] = useState<SlotDateTimeParts>(emptySlotDateTime)
  const APPLICATION_PAGE_SIZE = 25
  const [applicationPage, setApplicationPage] = useState(1)
  const TALENT_PAGE_SIZE = 25
  const [talentCandidates, setTalentCandidates] = useState<RecruitmentCandidate[]>(initialData.candidates ?? [])
  const [talentTotal, setTalentTotal] = useState<number>(initialData.candidatesTotal ?? (initialData.candidates ?? []).length)
  const [talentPage, setTalentPage] = useState(1)
  const [talentSearch, setTalentSearch] = useState('')
  const [talentStatusFilter, setTalentStatusFilter] = useState('')
  const [talentSourceFilter, setTalentSourceFilter] = useState('')
  const [talentLoading, setTalentLoading] = useState(false)
  const talentSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const statusFormAction: RecruitmentFormAction = transitionRecruitmentStatusAction
  const bookingInviteFormAction: RecruitmentFormAction = issueRecruitmentBookingInviteAction
  const hireFormAction: RecruitmentFormAction = inviteRecruitmentCandidateAsEmployeeAction
  const erasureFormAction: RecruitmentFormAction = eraseRecruitmentCandidateAction
  const rescoreFormAction: RecruitmentFormAction = rescoreRecruitmentApplicationAction
  const matchFormAction: RecruitmentFormAction = matchRecruitmentCandidateAction
  const outcomeFormAction: RecruitmentFormAction = recordRecruitmentAppointmentOutcomeAction
  // A plain <form action> drops the result, so a refusal is shown in a toast here.
  const submitOutcomeForm = async (formData: FormData): Promise<void> => {
    const result = await recordRecruitmentAppointmentOutcomeAction(formData)
    if (!result.success) toast.error(result.error)
  }
  const bulkFormAction: RecruitmentFormAction = bulkRecruitmentApplicationsAction
  const archiveApplicationFormAction: RecruitmentFormAction = archiveRecruitmentApplicationAction
  const restoreApplicationFormAction: RecruitmentFormAction = restoreRecruitmentApplicationAction
  const cancelSlotFormAction: RecruitmentFormAction = cancelRecruitmentSlotAction
  const restoreSlotFormAction: RecruitmentFormAction = restoreRecruitmentSlotAction
  const cancelAppointmentFormAction: RecruitmentFormAction = cancelRecruitmentAppointmentAction
  const rescheduleAppointmentFormAction: RecruitmentFormAction = rescheduleRecruitmentAppointmentAction
  const scheduleInterviewFormAction: RecruitmentFormAction = scheduleRecruitmentInterviewForCandidateAction
  const scheduleTrialFormAction: RecruitmentFormAction = scheduleRecruitmentTrialForCandidateAction
  const archiveAppointmentFormAction: RecruitmentFormAction = archiveRecruitmentAppointmentAction
  const restoreAppointmentFormAction: RecruitmentFormAction = restoreRecruitmentAppointmentAction
  const retryCommunicationFormAction: RecruitmentFormAction = retryRecruitmentCommunicationAction
  const cvRetryFormAction = (formData: FormData) => retryRecruitmentCvExtractionAction(null, formData)

  const applications = initialData.applications ?? []
  const postings = initialData.postings ?? []
  const slots = initialData.slots ?? []
  const appointments = initialData.appointments ?? []
  const candidates = initialData.candidates ?? []
  const communications = initialData.communications ?? []
  const templates = initialData.templates ?? []
  const scorecards = initialData.scorecards ?? []
  const statusEvents = initialData.statusEvents ?? []
  const aiRuns = initialData.aiRuns ?? []
  const dashboard = initialData.dashboard
  const activeApplications = applications.filter((application: any) => (
    !completedApplicationStatuses.has(application.status)
    && !application.duplicate_of_application_id
    && !application.archived_at
  ))
  const selectedPosting = postings.find((posting: any) => posting.id === selectedPostingId) ?? null
  const selectedApplication = applications.find((application: any) => application.id === selectedApplicationId) ?? null
  const selectedSlot = slots.find((slot: any) => slot.id === selectedSlotId) ?? null
  const selectedSlotAppointment = appointments.find((appointment: any) => (
    appointment.slot_id === selectedSlot?.id && appointment.status === 'scheduled'
  )) ?? null
  const selectedAppointment = appointments.find((appointment: any) => appointment.id === selectedAppointmentId) ?? null
  const selectedCommunication = communications.find((communication: any) => communication.id === selectedCommunicationId) ?? null
  const selectedTalentCandidate = talentCandidates.find((candidate: any) => candidate.id === selectedTalentCandidateId)
    ?? candidates.find((candidate: any) => candidate.id === selectedTalentCandidateId)
    ?? null
  const selectedCandidate = selectedApplication?.candidate
    ?? candidates.find((candidate: any) => candidate.id === (selectedCandidateId ?? selectedApplication?.candidate_id))
    ?? null
  const selectedCvExtractionMessage = cvExtractionMessage(selectedApplication?.candidate)
  const selectedCvProfileSummary = profileSummary(selectedApplication?.candidate)
  const selectedStrengths = asStringArray(selectedApplication?.ai_strengths).length > 0
    ? selectedApplication?.ai_strengths
    : profileArray(selectedApplication?.candidate, 'strengths')
  const selectedConcerns = asStringArray(selectedApplication?.ai_concerns).length > 0
    ? selectedApplication?.ai_concerns
    : profileArray(selectedApplication?.candidate, 'concerns')

  const filteredApplications = useMemo(() => {
    const query = search.trim().toLowerCase()
    return applications.filter((application: any) => {
      const candidate = application.candidate ?? {}
      const haystack = [
        candidate.first_name,
        candidate.last_name,
        candidate.email,
        candidate.phone,
        application.job_posting?.title,
        application.status,
        application.ai_recommendation,
      ].filter(Boolean).join(' ').toLowerCase()
      const isDuplicate = application.status === 'declined_duplicate' || Boolean(application.duplicate_of_application_id)
      const archivedMatches = showArchived ? Boolean(application.archived_at) : !application.archived_at
      const matchesStatus = statusFilter
        ? application.status === statusFilter && !isDuplicate
        : !completedApplicationStatuses.has(application.status) && !isDuplicate
      return archivedMatches && (!query || haystack.includes(query)) && matchesStatus
    }).sort((a: any, b: any) => {
      const scoreDiff = (b.ai_score ?? -1) - (a.ai_score ?? -1)
      return scoreDiff || toTime(b.created_at) - toTime(a.created_at)
    })
  }, [applications, search, showArchived, statusFilter])

  const applicationTotalPages = Math.max(1, Math.ceil(filteredApplications.length / APPLICATION_PAGE_SIZE))
  const paginatedApplications = filteredApplications.slice(
    (applicationPage - 1) * APPLICATION_PAGE_SIZE,
    applicationPage * APPLICATION_PAGE_SIZE,
  )

  const filteredSlots = slots.filter((slot: any) => showArchived ? Boolean(slot.archived_at) : !slot.archived_at)
  const filteredAppointments = appointments.filter((appointment: any) => showArchived ? Boolean(appointment.archived_at) : !appointment.archived_at)
  const filteredCommunications = communications

  const pipeline = useMemo(() => {
    const populatedStatuses = new Set(filteredApplications.map((application: any) => application.status))
    const columns = pipelineStatusOrder.filter(status => populatedStatuses.has(status))

    return columns.map(status => ({
      status,
      applications: filteredApplications.filter((application: any) => application.status === status),
    }))
  }, [filteredApplications])
  const selectedApplicationEvents = statusEvents.filter((event: any) => event.application_id === selectedApplication?.id).slice(0, 8)
  const selectedApplicationAiRuns = aiRuns.filter((run: any) => run.application_id === selectedApplication?.id || run.candidate_id === selectedCandidate?.id).slice(0, 8)
  const selectedApplicationAllCommunications = communications.filter((communication: any) => (
    communication.application_id === selectedApplication?.id || communication.candidate_id === selectedCandidate?.id
  ))
  const previousEmailForDraft = emailDraft && !emailDraft.error
    ? selectedApplicationAllCommunications.find((communication: any) => (
      communication.type === emailDraft.type
      && ['queued', 'sent'].includes(communication.delivery_status)
    ))
    : null
  const duplicateEmailWarning = previousEmailForDraft
    ? `This ${emailDraft?.type.replaceAll('_', ' ')} email is already ${previousEmailForDraft.delivery_status} for this application (${formatDateTime(previousEmailForDraft.sent_at || previousEmailForDraft.created_at)}).`
    : null
  const selectedApplicationStatus = selectedApplication?.status ?? ''
  const candidateHasEmail = Boolean(selectedApplication?.candidate?.email)
  const interviewInviteSent = selectedApplicationAllCommunications.some((communication: any) => (
    communication.type === 'interview_invite'
    && ['queued', 'sent'].includes(communication.delivery_status)
  ))
  const canSendInterviewBooking = Boolean(selectedApplication && [
    'new',
    'ai_screened',
    'shortlisted',
    'interview_invited',
    'on_hold',
  ].includes(selectedApplicationStatus))
  const nextActionHint = selectedApplication
    ? recruitmentNextActionHint(selectedApplicationStatus, interviewInviteSent)
    : null
  const selectedApplicationAppointments = appointments.filter((appointment: any) => (
    appointment.application_id === selectedApplication?.id || appointment.candidate_id === selectedCandidate?.id
  )).slice(0, 5)
  useEffect(() => {
    if (!detailDrawerOpen || !selectedCandidateId) {
      setCandidateTrail({ notes: [], systemChanges: [] })
      return
    }
    let cancelled = false
    getRecruitmentCandidateTrailAction(selectedCandidateId).then(result => {
      if (cancelled) return
      if (result.success && result.data) setCandidateTrail(result.data)
    }).catch(() => {
      // Background read for the drawer's history; the empty trail already shown is the fallback.
    })
    return () => { cancelled = true }
  }, [detailDrawerOpen, selectedCandidateId, addNoteState])
  /**
   * Split in two so the Notes tab can lead with what people actually wrote and keep
   * the machine trail behind a toggle. Communications are deliberately absent: the
   * Messages tab shows them in full, bodies included, so repeating the subject lines
   * here only added noise.
   */
  const candidateTrailEvents = useMemo(() => {
    type TrailEvent = { key: string; at: string; kind: string; title: string; detail?: string; actor?: string }
    const notes: TrailEvent[] = []
    const system: TrailEvent[] = []
    for (const note of candidateTrail.notes) {
      notes.push({ key: `note-${note.id}`, at: note.created_at, kind: 'note', title: 'Note', detail: note.content, actor: note.created_by_email ?? undefined })
    }
    for (const event of selectedApplicationEvents) {
      system.push({ key: `status-${event.id}`, at: event.created_at, kind: 'status', title: `Status → ${String(event.to_status ?? '').replaceAll('_', ' ')}`, detail: event.note ?? undefined })
    }
    for (const apt of selectedApplicationAppointments) {
      system.push({ key: `appt-${apt.id}`, at: apt.created_at, kind: 'appointment', title: `${apt.type === 'trial_shift' ? 'Trial' : 'Interview'} scheduled`, detail: formatSlotDateTime(apt.scheduled_start) })
      if (apt.outcome_recorded_at) {
        system.push({ key: `apt-out-${apt.id}`, at: apt.outcome_recorded_at, kind: 'appointment', title: `Appointment outcome: ${String(apt.status ?? '').replaceAll('_', ' ')}`, detail: apt.outcome ?? undefined })
      }
    }
    for (const run of selectedApplicationAiRuns) {
      system.push({ key: `ai-${run.id}`, at: run.created_at, kind: 'ai', title: `AI ${String(run.operation ?? '').replaceAll('_', ' ')} · ${run.status ?? ''}`, detail: run.model ?? undefined })
    }
    for (const change of candidateTrail.systemChanges) {
      system.push({ key: `sys-${change.id}`, at: change.at, kind: 'system', title: `${String(change.operation_type ?? '').replaceAll('_', ' ')} ${String(change.resource_type ?? '').replace('recruitment_', '').replaceAll('_', ' ')}`.trim(), detail: (change.changed_keys ?? []).join(', ') || undefined, actor: change.actor ?? undefined })
    }
    const newestFirst = (a: TrailEvent, b: TrailEvent) => new Date(b.at).getTime() - new Date(a.at).getTime()
    return {
      notes: notes.filter(e => e.at).sort(newestFirst),
      system: system.filter(e => e.at).sort(newestFirst),
    }
  }, [candidateTrail, selectedApplicationEvents, selectedApplicationAppointments, selectedApplicationAiRuns])
  // Duplicate guard is per APPLICATION (a candidate may hold several applications).
  const applicationHasFutureScheduled = (type: 'interview' | 'trial_shift') => appointments.some((appointment: any) => (
    appointment.application_id === selectedApplication?.id
    && appointment.type === type
    && appointment.status === 'scheduled'
    && toTime(appointment.scheduled_start) > Date.now()
  ))
  const openSlotsOfType = (type: 'interview' | 'trial_shift') => slots.filter((slot: any) => (
    !slot.archived_at
    && slot.status === 'open'
    && slot.type === type
    && toTime(slot.starts_at) > Date.now()
  ))
  const selectedApplicationHasScheduledInterview = applicationHasFutureScheduled('interview')
  const selectedApplicationHasScheduledTrial = applicationHasFutureScheduled('trial_shift')
  const selectedApplicationOpenInterviewSlots = openSlotsOfType('interview')
  const selectedApplicationOpenTrialSlots = openSlotsOfType('trial_shift')
  const canScheduleInterviewForCandidate = Boolean(selectedApplication && permissions.canEdit && !selectedApplicationHasScheduledInterview && [
    'new',
    'ai_screened',
    'shortlisted',
    'interview_invited',
    'on_hold',
  ].includes(selectedApplicationStatus))
  const canScheduleTrialForCandidate = Boolean(selectedApplication && permissions.canEdit && !selectedApplicationHasScheduledTrial && [
    'interviewed',
    'trial_offered',
    'on_hold',
  ].includes(selectedApplicationStatus))
  const canCreateEmployeeInvite = Boolean(permissions.canManage && candidateHasEmail)

  const stageActions = useMemo(() => (
    selectedApplication
      ? drawerStageActions({
        status: selectedApplicationStatus,
        canEdit: permissions.canEdit,
        canManage: permissions.canManage,
        canSendInterviewLink: permissions.canSend && candidateHasEmail && canSendInterviewBooking,
        canScheduleInterview: canScheduleInterviewForCandidate,
        canScheduleTrial: canScheduleTrialForCandidate,
        interviewInviteSent,
        canCreateEmployeeInvite,
      })
      : []
  ), [
    selectedApplication, selectedApplicationStatus, permissions, candidateHasEmail,
    canSendInterviewBooking, canScheduleInterviewForCandidate,
    canScheduleTrialForCandidate, interviewInviteSent, canCreateEmployeeInvite,
  ])
  const primaryStageAction = stageActions[0] ?? null
  const secondaryStageAction = stageActions[1] ?? null
  const overflowStageActions = stageActions.slice(2)
  const drawerTabCounts: Partial<Record<DrawerTab, number>> = {
    progress: selectedApplicationAppointments.length,
    messages: selectedApplicationAllCommunications.length,
    notes: candidateTrail.notes.length,
  }

  async function runPendingBarAction() {
    if (!pendingBarAction) return
    const action = pendingBarAction
    setPendingBarAction(null)
    setBarActionState(null)
    setBarActionPending(true)
    try {
      const result = await action.run()
      if (result && typeof result === 'object' && 'error' in result && (result as { error?: string }).error) {
        setBarActionState({ error: String((result as { error?: string }).error) })
        return
      }
      setBarActionState({ success: 'Done.' })
      router.refresh()
    } catch (error) {
      setBarActionState({ error: error instanceof Error ? error.message : 'Action failed.' })
    } finally {
      setBarActionPending(false)
    }
  }

  function queueStatusChange(status: string, note: string) {
    if (!selectedApplication) return
    const applicationId = selectedApplication.id
    setPendingBarAction({
      title: titleCase(status),
      message: `Move ${candidateName(selectedApplication.candidate)} to "${statusLabel(status)}"?`,
      confirmLabel: 'Move',
      run: () => {
        const formData = new FormData()
        formData.set('application_id', applicationId)
        formData.set('status', status)
        formData.set('note', note)
        return statusFormAction(formData)
      },
    })
  }

  function queueBookingInvite(type: 'interview' | 'trial_shift') {
    if (!selectedApplication) return
    const applicationId = selectedApplication.id
    const label = type === 'interview' ? 'interview' : 'trial'
    setPendingBarAction({
      title: `Send ${titleCase(label)} Booking Link`,
      message: `Email ${candidateName(selectedApplication.candidate)} a ${label} booking link?`,
      confirmLabel: 'Send',
      run: () => {
        const formData = new FormData()
        formData.set('application_id', applicationId)
        formData.set('type', type)
        return bookingInviteFormAction(formData)
      },
    })
  }

  function queueRescore() {
    if (!selectedApplication) return
    const applicationId = selectedApplication.id
    setPendingBarAction({
      title: 'Re-score AI Fit',
      message: 'Queue this application for a fresh AI score against the current posting?',
      confirmLabel: 'Re-score',
      run: () => {
        const formData = new FormData()
        formData.set('application_id', applicationId)
        return rescoreFormAction(formData)
      },
    })
  }

  function queueArchiveToggle() {
    if (!selectedApplication) return
    const applicationId = selectedApplication.id
    const archived = Boolean(selectedApplication.archived_at)
    setPendingBarAction({
      title: archived ? 'Restore Application' : 'Archive Application',
      message: archived ? 'Restore this application?' : 'Archive this application?',
      confirmLabel: archived ? 'Restore' : 'Archive',
      run: () => {
        const formData = new FormData()
        formData.set('application_id', applicationId)
        return archived ? restoreApplicationFormAction(formData) : archiveApplicationFormAction(formData)
      },
    })
  }

  /** Renders one action-bar action. Each kind knows how to submit or open itself. */
  function renderStageAction(action: DrawerActionSpec, variant: 'primary' | 'secondary') {
    if (!selectedApplication) return null
    switch (action.kind) {
      case 'status':
        return (
          <ActionFeedbackForm
            action={statusFormAction}
            successMessage={`${statusLabel(action.status)} saved.`}
            onSuccess={() => router.refresh()}
          >
            <input type="hidden" name="application_id" value={selectedApplication.id} />
            <input type="hidden" name="status" value={action.status} />
            <input type="hidden" name="note" value={action.note} />
            <SubmitButton variant={variant}>{action.label}</SubmitButton>
          </ActionFeedbackForm>
        )
      case 'decision':
        return (
          <Button
            type="button"
            size="sm"
            variant={action.danger && variant === 'secondary' ? 'danger' : variant}
            onClick={() => openDecision(action.decision)}
          >
            {action.label}
          </Button>
        )
      case 'booking':
        return (
          <ActionFeedbackForm
            action={bookingInviteFormAction}
            successMessage="Booking link sent."
            confirmTitle={action.label}
            confirmMessage={`Email ${candidateName(selectedApplication.candidate)} a booking link?`}
            confirmLabel="Send"
            onSuccess={() => router.refresh()}
          >
            <input type="hidden" name="application_id" value={selectedApplication.id} />
            <input type="hidden" name="type" value={action.bookingType} />
            <SubmitButton variant={variant}>{action.label}</SubmitButton>
          </ActionFeedbackForm>
        )
      case 'goto':
        return (
          <Button type="button" size="sm" variant={variant} onClick={() => setDrawerTab(action.tab)}>
            {action.label}
          </Button>
        )
      case 'hire':
        return (
          <Button type="button" size="sm" variant={variant} onClick={() => setHireDialogOpen(true)}>
            {action.label}
          </Button>
        )
    }
  }

  /** Queues an overflow-menu copy of a stage action behind the shared confirm dialog. */
  function queueStageAction(action: DrawerActionSpec) {
    switch (action.kind) {
      case 'status': return queueStatusChange(action.status, action.note)
      case 'booking': return queueBookingInvite(action.bookingType)
      case 'decision': return openDecision(action.decision)
      case 'goto': return setDrawerTab(action.tab)
      case 'hire': return setHireDialogOpen(true)
    }
  }

  async function draftEmail(applicationId: string, type: string) {
    setClientMessage(null)
    setEmailSendState(null)
    setEmailDraft(null)
    const formData = new FormData()
    formData.set('application_id', applicationId)
    formData.set('type', type)
    const result = await draftRecruitmentEmailAction(formData)
    if (!result.success || !result.data || !(result.data as any).success) {
      setEmailDraft({ type, subject: '', body: '', error: !result.success ? result.error : (result.data as any).error })
      return
    }
    setEmailDraft({
      type,
      subject: (result.data as any).subject,
      body: (result.data as any).body,
      runId: (result.data as any).runId ?? null,
    })
  }

  async function sendDecisionEmail(formData: FormData) {
    setClientMessage(null)
    setEmailSendState(null)
    const result = await sendRecruitmentDecisionEmailAction(formData)
    if (!result.success) {
      setEmailSendState({ success: false, error: result.error })
      return
    }
    setEmailDraft(null)
    setEmailSendState({ success: true, message: result.message ?? 'Recruitment email sent.' })
    router.refresh()
  }

  async function openCv(candidateId: string) {
    setClientMessage(null)
    const result = await getRecruitmentCvUrlAction(candidateId)
    if (!result.success || !result.data?.url) {
      setClientMessage(result.success ? 'No CV file is available.' : result.error)
      return
    }
    window.open(result.data.url, '_blank', 'noopener,noreferrer')
  }

  /**
   * Both kits are server-rendered A4 PDFs. The trial brief used to be a plain-text
   * dump written into a pop-up as a single `<pre>`, which is why it never printed
   * properly; it now goes through the same route pattern as the interview kit.
   */
  function buildPrintable(applicationId: string, kind: 'interview' | 'trial') {
    setClientMessage(null)
    const path = kind === 'interview' ? 'interview-kit' : 'trial-brief'
    const opened = window.open(
      `/api/recruitment/applications/${encodeURIComponent(applicationId)}/${path}`,
      '_blank',
      'noopener,noreferrer',
    )
    if (!opened) {
      setClientMessage(`Pop-up blocked. Allow pop-ups and try ${kind === 'interview' ? 'Interview kit' : 'Trial brief'} again.`)
    }
  }

  async function loadTalent(opts: { page: number; search: string; status: string; source: string }) {
    setTalentLoading(true)
    try {
      const result = await getRecruitmentCandidates({
        page: opts.page,
        pageSize: TALENT_PAGE_SIZE,
        search: opts.search || null,
        extractionStatus: opts.status || null,
        source: opts.source || null,
      })
      if (result.success && result.data) {
        setTalentCandidates(result.data.candidates)
        setTalentTotal(result.data.totalCount)
        setTalentPage(result.data.page)
      } else if (!result.success) {
        setClientMessage(result.error)
      }
    } finally {
      setTalentLoading(false)
    }
  }

  function handleTalentSearch(value: string) {
    setTalentSearch(value)
    if (talentSearchTimer.current) clearTimeout(talentSearchTimer.current)
    talentSearchTimer.current = setTimeout(() => {
      loadTalent({ page: 1, search: value, status: talentStatusFilter, source: talentSourceFilter })
    }, 300)
  }

  function handleTalentStatusFilter(value: string) {
    setTalentStatusFilter(value)
    loadTalent({ page: 1, search: talentSearch, status: value, source: talentSourceFilter })
  }

  function handleTalentSourceFilter(value: string) {
    setTalentSourceFilter(value)
    loadTalent({ page: 1, search: talentSearch, status: talentStatusFilter, source: value })
  }

  function handleTalentPageChange(page: number) {
    loadTalent({ page, search: talentSearch, status: talentStatusFilter, source: talentSourceFilter })
  }

  useEffect(() => {
    if (decisionState?.success) {
      setDecisionDialog(null)
      router.refresh()
    }
  }, [decisionState, router])

  function openDecision(decision: 'reject'|'offer'|'decline_duplicate'|'withdraw'|'hold') {
    if (!selectedApplication) return
    setDecisionDialog({ decision })
    const template = DECISION_CONFIG[decision].template
    setDecisionSendEmail(Boolean(template) && candidateHasEmail)
    setDecisionEmail({ subject: '', body: '' })
    if (template) {
      setDecisionLoadingPreview(true)
      previewRecruitmentDecisionEmailAction(selectedApplication.id, template).then(result => {
        setDecisionLoadingPreview(false)
        if (result.success && result.data) setDecisionEmail(result.data)
      })
    }
  }

  async function improveDecisionEmailWithAi() {
    if (!selectedApplication || !decisionDialog) return
    const template = DECISION_CONFIG[decisionDialog.decision].template
    if (!template) return
    try {
      const formData = new FormData()
      formData.set('application_id', selectedApplication.id)
      formData.set('type', template)
      const result = await draftRecruitmentEmailAction(formData)
      if (result?.success) {
        const data = result.data as { subject?: string; body?: string } | undefined
        if (data && (data.subject || data.body)) {
          setDecisionEmail({ subject: data.subject ?? '', body: data.body ?? '' })
        }
      }
    } catch {
      // best-effort: never block the dialog if the AI draft fails
    }
  }

  function openApplicationDetail(application: any) {
    setSelectedApplicationId(application.id)
    setSelectedCandidateId(application.candidate_id)
    setEmailDraft(null)
    setEmailSendState(null)
    setClientMessage(null)
    setHireDialogOpen(false)
    setStageDialogOpen(false)
    setPendingBarAction(null)
    setBarActionState(null)
    // The action bar is stage-aware and always on screen, so the drawer no longer
    // needs to guess a tab. It always opens on the same one.
    setDrawerTab('candidate')
    setDetailDrawerOpen(true)
  }

  function openPostingDetail(posting: any) {
    setSelectedPostingId(posting.id)
    setPostingDrawerOpen(true)
  }

  function openSlotDetail(slot: any) {
    setSelectedSlotId(slot.id)
    setSlotDrawerOpen(true)
  }

  function openBookedSlotAppointment(slot: any) {
    const appointment = appointments.find((candidateAppointment: any) => (
      candidateAppointment.slot_id === slot.id && candidateAppointment.status === 'scheduled'
    ))
    if (appointment) {
      openAppointmentDetail(appointment)
      return
    }
    openSlotDetail(slot)
  }

  function openAppointmentDetail(appointment: any) {
    setSelectedAppointmentId(appointment.id)
    setAppointmentDrawerOpen(true)
  }

  function openCommunicationDetail(communication: any) {
    setSelectedCommunicationId(communication.id)
    setCommunicationDrawerOpen(true)
  }

  function openTalentDetail(candidate: any) {
    setSelectedTalentCandidateId(candidate.id)
    setTalentDrawerOpen(true)
  }

  function toggleBulkId(applicationId: string, checked: boolean) {
    setSelectedBulkIds(ids => checked ? Array.from(new Set([...ids, applicationId])) : ids.filter(id => id !== applicationId))
  }

  async function exportApplicationsCsv() {
    setClientMessage(null)
    const formData = new FormData()
    selectedBulkIds.forEach(id => formData.append('ids', id))
    const result = await exportRecruitmentApplicationsCsvAction(formData)
    if (!result.success || !result.data?.csv) {
      setClientMessage(result.success ? 'Export failed.' : result.error)
      return
    }
    const blob = new Blob([result.data.csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'recruitment-applications.csv'
    link.click()
    URL.revokeObjectURL(url)
  }

  const talentTotalPages = Math.max(1, Math.ceil(talentTotal / TALENT_PAGE_SIZE))

  return (
    <PageLayout
      {...RECRUITMENT_LAYOUT}
      headerActions={permissions.canManage ? (
        <>
          <form action={cvBatchAction}>
            <input type="hidden" name="limit" value="10" />
            <Button type="submit" size="sm" variant="secondary" icon={<Icon name="refresh" size={16} />}>
              Retry CV Reviews
            </Button>
            <ActionStateMessage state={cvBatchState} />
          </form>
          {/* Irreversible once switched on: removes contact details and deletes CVs, so it asks first. */}
          <ActionFeedbackForm
            action={() => runRecruitmentRetentionAction()}
            confirmTitle="Run Retention"
            confirmLabel="Run"
            confirmMessage="This looks at everyone who was not hired and whose most recent application is older than the retention period, whether or not a decision was ever recorded. Until the job has been switched on it only reports how many are due and removes nothing. Once it is switched on, their contact details, CV details, application answers, AI screening results, notes and the text of messages sent to them are removed, their interview calendar entries are taken off the calendar, and their CV files are permanently deleted. Their name, the role, the date, the outcome and the reason are kept. Up to 100 applicants are cleared each run. This cannot be undone."
            confirmTone="danger"
            successMessage="Recruitment retention cleanup completed."
          >
            <Button type="submit" size="sm" variant="secondary" icon={<Icon name="trash" size={16} />}>
              Run Retention
            </Button>
          </ActionFeedbackForm>
        </>
      ) : undefined}
    >
        {/* Figures only: the Schedule tab below is the one way to the interviews and trials. */}
        <StatGrid columns={4}>
          {(dashboard?.actionItems ?? []).map((item: any) => (
            <Stat
              key={item.id}
              label={item.label}
              value={item.count}
              icon={<Icon name={ACTION_ITEM_ICONS[item.id] ?? 'userPlus'} size={20} />}
            />
          ))}
        </StatGrid>

        <Tabs
          aria-label="Recruitment views"
          activeTab={activeTab}
          onTabChange={(id) => setActiveTab(id as DashboardTab)}
          tabs={[
            { id: 'pipeline', label: 'Pipeline', count: activeApplications.length },
            { id: 'applications', label: 'Applications', count: activeApplications.length },
            { id: 'postings', label: 'Postings', count: postings.length },
            { id: 'schedule', label: 'Schedule', count: appointments.length },
            { id: 'talent', label: 'Talent Pool', count: talentTotal },
            { id: 'templates', label: 'Templates', count: templates.length },
            { id: 'communications', label: 'Comms', count: communications.length },
          ]}
        />

        {(activeTab === 'pipeline' || activeTab === 'applications') && (
          <>
            {/* The filters, in one row directly above the list they filter. */}
            <div className="flex flex-wrap items-end gap-3">
              <SearchInput
                value={search}
                onChange={(value) => {
                  setSearch(value)
                  setApplicationPage(1)
                  setSelectedBulkIds([])
                }}
                placeholder="Search candidates, role, status..."
                aria-label="Search applications"
                className="w-full sm:w-80"
              />
              <Select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={event => {
                  setStatusFilter(event.target.value)
                  setApplicationPage(1)
                  setSelectedBulkIds([])
                }}
                className="w-full sm:w-48"
              >
                <option value="">Active statuses</option>
                {statusOptions.map(status => (
                  <option key={status} value={status}>{status.replaceAll('_', ' ')}</option>
                ))}
              </Select>
              <div className="flex h-input-h items-center">
                <Checkbox
                  label="Show archived"
                  checked={showArchived}
                  onChange={checked => {
                    setShowArchived(checked)
                    setApplicationPage(1)
                    setSelectedBulkIds([])
                  }}
                />
              </div>
              {clientMessage && <p className="flex h-input-h items-center text-xs text-text-muted">{clientMessage}</p>}
            </div>

            {activeTab === 'pipeline' && (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-8">
                {pipeline.map(column => (
                  <Card key={column.status}>
                    <CardHeader
                      title={titleCase(column.status)}
                      action={<span className="text-xs text-text-muted">{column.applications.length}</span>}
                    />
                    <CardBody className="space-y-2 p-3">
                      {column.applications.length === 0 && (
                        <Empty size="sm" title="No applications" />
                      )}
                      {column.applications.map((application: any) => {
                        const upcomingForApp = appointments
                          .filter((ap: any) => ap.application_id === application.id && ap.status === 'scheduled' && toTime(ap.scheduled_start) > Date.now())
                          .sort((a: any, b: any) => toTime(a.scheduled_start) - toTime(b.scheduled_start))
                        const nextAppt = upcomingForApp[0]
                        // A pipeline card: several lines in one click target. A DS Button is a
                        // fixed-height control, so the cards of this board stay native buttons.
                        return (
                          <button
                            type="button"
                            key={application.id}
                            onClick={() => openApplicationDetail(application)}
                            className="w-full rounded-default border border-border bg-surface-2 p-2 text-left hover:border-primary focus-visible:outline-hidden focus-visible:shadow-ring"
                          >
                            <p className="truncate text-sm font-medium text-text-strong">{candidateName(application.candidate)}</p>
                            <p className="truncate text-xs text-text-muted">{roleTitle(application)}</p>
                            <div className="mt-1 flex items-center justify-between gap-2">
                              <Badge tone={scoreTone(application.ai_score)}>
                                {scoreText(application.ai_score)}
                              </Badge>
                              <span className="truncate text-xs text-text-muted">{formatDateTime(application.created_at)}</span>
                            </div>
                            {nextAppt && (
                              <p className="mt-1 truncate text-xs text-primary">
                                <Icon name="clock" size={12} className="mr-1 inline" />
                                {nextAppt.type === 'trial_shift' ? 'Trial' : 'Interview'} {formatSlotDateTime(nextAppt.scheduled_start)}
                              </p>
                            )}
                          </button>
                        )
                      })}
                    </CardBody>
                  </Card>
                ))}
              </div>
            )}

            {activeTab === 'applications' && (
              <Card>
                <CardHeader title="Applications" />
                {permissions.canEdit && selectedBulkIds.length > 0 && (
                  <ActionFeedbackForm
                    action={bulkFormAction}
                    className="flex flex-wrap items-center gap-2 border-b border-border bg-surface-2 px-pad-card py-3"
                    confirmTitle="Apply Bulk Action"
                    confirmMessage="Apply this change to the selected applications?"
                    confirmLabel="Apply"
                    successMessage="Bulk action applied."
                  >
                    {selectedBulkIds.map(id => <input key={id} type="hidden" name="ids" value={id} />)}
                    <span className="text-sm text-text-muted">{selectedBulkIds.length} selected</span>
                    <Select name="bulk_action" defaultValue="status" className="w-36" aria-label="Bulk action">
                      <option value="status">Set status</option>
                      <option value="reject">Reject</option>
                      <option value="archive">Archive</option>
                      <option value="restore">Restore</option>
                    </Select>
                    <Select name="status" defaultValue="on_hold" className="w-44" aria-label="Status to set">
                      {statusOptions.map(status => (
                        <option key={status} value={status}>{status.replaceAll('_', ' ')}</option>
                      ))}
                    </Select>
                    <Input name="note" placeholder="Note or rejection reason" className="w-56" aria-label="Note or rejection reason" />
                    <SubmitButton variant="secondary">Apply</SubmitButton>
                    {permissions.canExport && (
                      <Button type="button" size="sm" variant="secondary" onClick={exportApplicationsCsv}>
                        Export CSV
                      </Button>
                    )}
                  </ActionFeedbackForm>
                )}
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        <Checkbox
                          aria-label="Select all applications on this page"
                          checked={paginatedApplications.length > 0 && paginatedApplications.every((application: any) => selectedBulkIds.includes(application.id))}
                          onChange={checked => {
                            const pageIds = paginatedApplications.map((application: any) => application.id)
                            setSelectedBulkIds((current) => checked
                              ? Array.from(new Set([...current, ...pageIds]))
                              : current.filter((id) => !pageIds.includes(id)))
                          }}
                        />
                      </TableHead>
                      <TableHead>Candidate</TableHead>
                      <TableHead>Applied</TableHead>
                      <TableHead>Role</TableHead>
                      <TableHead>Score</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {paginatedApplications.map((application: any) => (
                      <TableRow
                        key={application.id}
                        className={[
                          scoreRowClass(application.ai_score),
                          selectedApplication?.id === application.id ? 'bg-primary-soft' : '',
                        ].filter(Boolean).join(' ')}
                      >
                        <TableCell className="align-top">
                          <Checkbox
                            aria-label={`Select ${candidateName(application.candidate)}`}
                            checked={selectedBulkIds.includes(application.id)}
                            onChange={checked => toggleBulkId(application.id, checked)}
                          />
                        </TableCell>
                        <TableCell className="align-top whitespace-normal">
                          <Button
                            type="button"
                            variant="link"
                            className="whitespace-normal text-left"
                            onClick={() => openApplicationDetail(application)}
                          >
                            {candidateName(application.candidate)}
                          </Button>
                          <p className="text-xs text-text-muted">{application.candidate?.email}</p>
                        </TableCell>
                        <TableCell className="align-top whitespace-normal text-sm text-text">
                          {formatDateTime(application.created_at)}
                        </TableCell>
                        <TableCell className="align-top whitespace-normal">{roleTitle(application)}</TableCell>
                        <TableCell className="align-top">
                          <Badge tone={scoreTone(application.ai_score)}>
                            {scoreText(application.ai_score)}
                          </Badge>
                          {application.ai_recommendation && (
                            <span className="ml-2 text-xs text-text-muted">{application.ai_recommendation.replaceAll('_', ' ')}</span>
                          )}
                          {application.job_posting?.version && application.ai_scored_against_version && application.ai_scored_against_version !== application.job_posting.version && (
                            <Badge tone={RECRUITMENT_FLAG_TONE.stale} className="ml-2">stale</Badge>
                          )}
                        </TableCell>
                        <TableCell className="align-top">
                          {application.status.replaceAll('_', ' ')}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {filteredApplications.length === 0 && (
                  <Empty
                    size="sm"
                    title={
                      search.trim() || statusFilter
                        ? 'No applications match these filters'
                        : showArchived ? 'No archived applications yet' : 'No applications yet'
                    }
                  />
                )}
                {filteredApplications.length > APPLICATION_PAGE_SIZE && (
                  <TablePagination
                    page={applicationPage}
                    totalPages={applicationTotalPages}
                    totalItems={filteredApplications.length}
                    pageSize={APPLICATION_PAGE_SIZE}
                    onPageChange={(page) => setApplicationPage(page)}
                  />
                )}
              </Card>
            )}

            <Drawer
              open={detailDrawerOpen && Boolean(selectedApplication)}
              onClose={() => setDetailDrawerOpen(false)}
              title={selectedApplication ? candidateName(selectedApplication.candidate) : 'Application Detail'}
              width="min(980px, 100vw)"
            >
              {selectedApplication && (
                <div className="space-y-4">
                  {/* Summary, action bar and tabs stay pinned while the tab body scrolls,
                      so the next step is reachable from anywhere in the drawer. */}
                  <div className="sticky top-0 z-20 -mx-5 -mt-5 bg-surface px-5 pb-3 pt-5">
                    {/* The drawer's own title bar already carries the name, so this block
                        stays to two lines. Everything sticky costs screen on a phone. */}
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={RECRUITMENT_STAGE_TONE}>{statusLabel(selectedApplication.status)}</Badge>
                      <Badge tone={scoreTone(selectedApplication.ai_score)}>AI {selectedApplication.ai_score ?? '-'} · {selectedApplication.ai_recommendation?.replaceAll('_', ' ') || 'review'}</Badge>
                      <Badge tone={recruitmentRightToWorkTone(selectedApplication.candidate?.right_to_work_status)}>RTW: {rtwLabel(selectedApplication.candidate?.right_to_work_status)}</Badge>
                      {selectedApplication.archived_at && <Badge tone={RECRUITMENT_FLAG_TONE.archived}>Archived</Badge>}
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-text-muted">
                      <span>{roleTitle(selectedApplication)} · {selectedApplication.source} · applied {formatDateTime(selectedApplication.created_at)}</span>
                      <span aria-hidden="true">·</span>
                      {selectedApplication.candidate?.email
                        ? <a className="rounded-sm text-primary hover:underline focus-visible:outline-hidden focus-visible:shadow-ring" href={`mailto:${selectedApplication.candidate.email}`}>{selectedApplication.candidate.email}</a>
                        : <span>No email on file</span>}
                      <span aria-hidden="true">·</span>
                      {(selectedApplication.candidate?.phone || selectedApplication.candidate?.phone_e164)
                        ? <a className="rounded-sm text-primary hover:underline focus-visible:outline-hidden focus-visible:shadow-ring" href={`tel:${selectedApplication.candidate.phone_e164 || selectedApplication.candidate.phone}`}>{selectedApplication.candidate.phone || selectedApplication.candidate.phone_e164}</a>
                        : <span>No phone on file</span>}
                    </p>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      {primaryStageAction && renderStageAction(primaryStageAction, 'primary')}
                      {secondaryStageAction && renderStageAction(secondaryStageAction, 'secondary')}
                      <Dropdown
                        trigger={
                          <Button type="button" size="sm" variant="secondary" iconRight={<Icon name="chevronDown" size={14} />}>
                            More
                          </Button>
                        }
                        align="left"
                      >
                        {overflowStageActions.map(action => (
                          <DropdownItem key={`${action.kind}-${action.label}`} onClick={() => queueStageAction(action)}>
                            {action.label}
                          </DropdownItem>
                        ))}
                        {permissions.canEdit && <DropdownItem onClick={() => openDecision('reject')} danger>Reject</DropdownItem>}
                        {permissions.canManage && <DropdownItem onClick={() => openDecision('offer')}>Make Offer</DropdownItem>}
                        {permissions.canManage && <DropdownItem onClick={() => openDecision('decline_duplicate')}>Already Considered</DropdownItem>}
                        {permissions.canEdit && <DropdownItem onClick={() => openDecision('withdraw')}>Mark Withdrawn</DropdownItem>}
                        {permissions.canEdit && <DropdownItem onClick={() => openDecision('hold')}>Put on Hold</DropdownItem>}
                        {canCreateEmployeeInvite && <DropdownItem onClick={() => setHireDialogOpen(true)}>Create Employee Invite</DropdownItem>}
                        {permissions.canEdit && <DropdownItem onClick={() => setStageDialogOpen(true)}>Change Stage Manually</DropdownItem>}
                        {permissions.canManage && selectedApplication.job_posting_id && <DropdownItem onClick={queueRescore}>Re-score AI Fit</DropdownItem>}
                        {permissions.canEdit && (
                          <DropdownItem onClick={queueArchiveToggle} danger={!selectedApplication.archived_at}>
                            {selectedApplication.archived_at ? 'Restore Application' : 'Archive Application'}
                          </DropdownItem>
                        )}
                      </Dropdown>
                    </div>
                    {nextActionHint && <p className="mt-2 text-xs text-text-muted">{nextActionHint}</p>}
                    {barActionPending && <p className="mt-1 flex items-center gap-1.5 text-xs text-text-muted"><Spinner size="sm" />Working…</p>}
                    {barActionState?.error && <p className="mt-1 text-xs text-danger-fg">{barActionState.error}</p>}
                    {barActionState?.success && <p className="mt-1 text-xs text-success-fg">{barActionState.success}</p>}

                    {/* The border lives on the tab strip, not the sticky wrapper, so the
                        wrapper can carry padding below it. Without that padding, content
                        scrolls up flush against the tabs and reads as clipped. */}
                    <div className="mt-3">
                      <Tabs
                        aria-label="Application details"
                        activeTab={drawerTab}
                        onTabChange={(id) => setDrawerTab(id as DrawerTab)}
                        tabs={DRAWER_TABS.map(tab => {
                          const count = drawerTabCounts[tab.id]
                          return {
                            id: tab.id,
                            label: tab.label,
                            count: typeof count === 'number' && count > 0 ? count : undefined,
                          }
                        })}
                      />
                    </div>
                  </div>

                  {clientMessage && <p className="text-xs text-text-muted">{clientMessage}</p>}

                  {drawerTab === 'candidate' && (
                    <div className="space-y-4">
                      {(() => {
                        const a = selectedApplication
                        const answerRows: Array<[string, string]> = []
                        const pushAnswer = (label: string, value: unknown) => {
                          if (value === null || value === undefined) return
                          const text = typeof value === 'string' ? value : JSON.stringify(value)
                          const trimmed = text.trim()
                          if (trimmed.length === 0 || trimmed === '{}' || trimmed === '[]' || trimmed === 'null') return
                          answerRows.push([label, trimmed])
                        }
                        const { availability, preferredRole } = formatAvailabilityAnswer(a?.availability)
                        pushAnswer('Availability', availability)
                        pushAnswer('Preferred role', preferredRole)
                        pushAnswer('Experience', a?.relevant_experience_answer)
                        pushAnswer('Travel', a?.travel_answer)
                        pushAnswer('Can start', a?.start_availability)
                        pushAnswer('Cover note', a?.cover_note)
                        if (answerRows.length === 0) return null
                        return (
                          <div>
                            <p className={SUB_LABEL}>Their answers</p>
                            <dl className="mt-1 space-y-1 text-sm text-text">
                              {answerRows.map(([label, value]) => (
                                <div key={label} className="whitespace-pre-wrap"><span className="text-text-muted">{label}:</span> {value}</div>
                              ))}
                            </dl>
                          </div>
                        )
                      })()}

                      {selectedCvExtractionMessage && (
                        <Alert tone="warning" title="CV extraction needs review">
                          <p>{selectedCvExtractionMessage}</p>
                          {selectedApplication.candidate?.cv_file_path && (
                            <ActionFeedbackForm action={cvRetryFormAction} className="mt-2 flex flex-wrap items-center gap-2" successMessage="CV extraction retry queued.">
                              <input type="hidden" name="candidate_id" value={selectedApplication.candidate_id} />
                              <Button type="submit" size="xs" variant="secondary" icon={<Icon name="refresh" size={16} />}>
                                Retry CV
                              </Button>
                            </ActionFeedbackForm>
                          )}
                        </Alert>
                      )}
                      <div>
                        <p className={SUB_LABEL}>Rationale</p>
                        <p className="text-sm text-text">{selectedApplication.ai_rationale || selectedCvProfileSummary || 'No AI rationale recorded.'}</p>
                      </div>
                      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                        <div>
                          <p className={SUB_LABEL}>Strengths</p>
                          <p className="text-sm text-text">{textList(selectedStrengths)}</p>
                        </div>
                        <div>
                          <p className={SUB_LABEL}>Concerns</p>
                          <p className="text-sm text-text">{textList(selectedConcerns)}</p>
                        </div>
                      </div>
                      {/* Read-only context for judging the concerns above. Drafting the
                          follow-up email itself lives in Messages, with every other template. */}
                      <div>
                        <p className={SUB_LABEL}>Role prerequisites</p>
                        <p className="mt-1 whitespace-pre-wrap text-sm text-text">{selectedApplication.job_posting?.requirements || 'No role prerequisites recorded.'}</p>
                        {selectedApplication.job_posting?.ai_scoring_notes && (
                          <p className="mt-2 whitespace-pre-wrap text-xs text-text-muted">Screening notes: {selectedApplication.job_posting.ai_scoring_notes}</p>
                        )}
                      </div>
                      {extractedProfile(selectedApplication.candidate) && (
                        <Card variant="secondary">
                          <CardHeader title="CV Profile" />
                          <CardBody className="space-y-1 text-sm text-text">
                            <p>Skills: {textList(profileArray(selectedApplication.candidate, 'relevant_skills'))}</p>
                            <p>Recommended roles: {textList(profileArray(selectedApplication.candidate, 'recommended_role_types'))}</p>
                            <p>Role fit: {roleFitSummary(selectedApplication.candidate)}</p>
                          </CardBody>
                        </Card>
                      )}
                      {selectedApplication.candidate?.cv_file_path && (
                        <Button type="button" size="sm" variant="secondary" icon={<Icon name="fileText" size={16} />} onClick={() => openCv(selectedApplication.candidate_id)}>
                          Open CV
                        </Button>
                      )}

                      {/* Compliance facts stay readable without opening the edit form.
                          Right to work also has a chip in the drawer header. */}
                      <div>
                        <p className={SUB_LABEL}>Details</p>
                        <dl className="mt-1 space-y-1 text-sm text-text">
                          <div><span className="text-text-muted">Location:</span> {selectedApplication.candidate?.location || 'Not recorded'}</div>
                          <div>
                            <span className="text-text-muted">Right to work:</span> {rtwLabel(selectedApplication.candidate?.right_to_work_status)}
                            {selectedApplication.candidate?.right_to_work_document_type ? ` · ${selectedApplication.candidate.right_to_work_document_type}` : ''}
                            {selectedApplication.candidate?.right_to_work_checked_at ? ` · checked ${formatDateTime(selectedApplication.candidate.right_to_work_checked_at)}` : ''}
                          </div>
                          <div>
                            <span className="text-text-muted">Consent:</span> SMS {selectedApplication.candidate?.sms_consent ? 'yes' : 'no'} · future recruitment {selectedApplication.candidate?.future_recruitment_consent ? 'yes' : 'no'}
                          </div>
                        </dl>
                      </div>

                      {(() => {
                        const candidate = selectedApplication.candidate
                        const otherApplications = applications.filter((app: any) => (
                          app.candidate_id === selectedApplication.candidate_id && app.id !== selectedApplication.id
                        ))
                        const isTalentPool = selectedApplication.status === 'talent_pool'
                        const converted = Boolean(candidate?.converted_employee_id)
                        if (otherApplications.length === 0 && !isTalentPool && !converted) return null
                        return (
                          <Card variant="secondary">
                            <CardHeader title="Elsewhere in Recruitment" />
                            <CardBody className="space-y-1">
                              {converted && <p className="text-sm text-text">Converted to employee</p>}
                              {isTalentPool && <p className="text-sm text-text">In talent pool</p>}
                              {otherApplications.length > 0 && (
                                <div className="text-sm text-text">
                                  <p className="text-xs text-text-muted">Other applications</p>
                                  {otherApplications.map((app: any) => (
                                    <p key={app.id} className="text-xs text-text-muted">
                                      {roleTitle(app)} · {statusLabel(app.status)} · {formatDateTime(app.created_at)}
                                    </p>
                                  ))}
                                </div>
                              )}
                            </CardBody>
                          </Card>
                        )
                      })()}

                      {permissions.canEdit && (
                        <Card variant="secondary">
                          <details>
                            <summary className="cursor-pointer rounded-sm text-sm font-medium text-primary focus-visible:outline-hidden focus-visible:shadow-ring">Edit Candidate Details</summary>
                            <form action={candidateUpdateAction} className="mt-3 space-y-3 border-t border-border pt-3">
                              <input type="hidden" name="candidate_id" value={selectedApplication.candidate_id} />
                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <Field label="First name">
                                  <Input name="first_name" defaultValue={selectedApplication.candidate?.first_name ?? ''} placeholder="First name" />
                                </Field>
                                <Field label="Last name">
                                  <Input name="last_name" defaultValue={selectedApplication.candidate?.last_name ?? ''} placeholder="Last name" />
                                </Field>
                              </div>
                              <Field label="Email">
                                <Input name="email" defaultValue={selectedApplication.candidate?.email ?? ''} placeholder="Email" />
                              </Field>
                              <Field label="Phone">
                                <Input name="phone" defaultValue={selectedApplication.candidate?.phone ?? ''} placeholder="Phone" />
                              </Field>
                              <Field label="Location">
                                <Input name="location" defaultValue={selectedApplication.candidate?.location ?? ''} placeholder="Location" />
                              </Field>
                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <Field label="Right to work">
                                  <Select name="right_to_work_status" defaultValue={selectedApplication.candidate?.right_to_work_status ?? 'not_checked'}>
                                    <option value="not_checked">Not checked</option>
                                    <option value="pending">Pending</option>
                                    <option value="verified">Verified</option>
                                    <option value="failed">Failed</option>
                                  </Select>
                                </Field>
                                <Field label="Document type">
                                  <Select name="right_to_work_document_type" defaultValue={selectedApplication.candidate?.right_to_work_document_type ?? ''}>
                                    <option value="">Not set</option>
                                    <option value="Passport">Passport</option>
                                    <option value="Biometric Residence Permit">Biometric Residence Permit</option>
                                    <option value="Share Code">Share Code</option>
                                    <option value="List A">List A</option>
                                    <option value="List B">List B</option>
                                    <option value="Other">Other</option>
                                  </Select>
                                </Field>
                              </div>
                              <Field label="Right to work checked at">
                                <Input name="right_to_work_checked_at" type="datetime-local" defaultValue={todayLocalDateTime(selectedApplication.candidate?.right_to_work_checked_at)} />
                              </Field>
                              <Field label="Notes for AI context">
                                <Textarea name="notes" defaultValue={selectedApplication.candidate?.notes ?? ''} placeholder="Recruitment notes" rows={3} />
                              </Field>
                              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                <Checkbox name="sms_consent" defaultChecked={selectedApplication.candidate?.sms_consent === true} label="SMS consent" />
                                <Checkbox name="future_recruitment_consent" defaultChecked={selectedApplication.candidate?.future_recruitment_consent === true} label="Future recruitment consent" />
                              </div>
                              <FormFooter start={<ActionStateMessage state={candidateUpdateState} />}>
                                <SubmitButton>Save Changes</SubmitButton>
                              </FormFooter>
                            </form>
                          </details>
                        </Card>
                      )}
                    </div>
                  )}

                  {drawerTab === 'progress' && (
                    <div className="space-y-3">
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className={SUB_LABEL}>Interviews and trials</p>
                          <div className="flex flex-wrap gap-2">
                            <Button type="button" size="xs" variant="secondary" icon={<Icon name="printer" size={16} />} onClick={() => buildPrintable(selectedApplication.id, 'interview')}>Interview Kit</Button>
                            <Button type="button" size="xs" variant="secondary" icon={<Icon name="printer" size={16} />} onClick={() => buildPrintable(selectedApplication.id, 'trial')}>Trial Brief</Button>
                          </div>
                        </div>
                        {selectedApplicationAppointments.length === 0 && (
                          <Empty size="sm" title="No interview or trial scheduled yet" />
                        )}
                        {selectedApplicationAppointments.map((apt: any) => {
                          const aptScorecards = scorecards.filter((sc: any) => sc.appointment_id === apt.id)
                          const interviewerName = apt.supervisor
                            ? displayName(apt.supervisor, '')
                            : ''
                          const rescheduleSlots = slots.filter((slot: any) => (
                            !slot.archived_at && slot.status === 'open' && slot.type === apt.type
                          ))
                          // "Record interview outcome" in the action bar sends you here, so an
                          // appointment that has already happened and still has no outcome opens
                          // its own controls rather than hiding them behind another click.
                          const awaitingOutcome = apt.status === 'scheduled'
                            && !apt.outcome_recorded_at
                            && toTime(apt.scheduled_start) < Date.now()
                          return (
                            <Card key={apt.id} variant="secondary" padding="sm">
                              <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-sm font-medium text-text-strong">{apt.type === 'trial_shift' ? 'Trial shift' : 'Interview'}</span>
                                <Badge tone={RECRUITMENT_APPOINTMENT_STATUS_TONE}>{String(apt.status).replaceAll('_', ' ')}</Badge>
                              </div>
                              <p className="text-sm text-text">{formatSlotDateTime(apt.scheduled_start)}</p>
                              <p className="text-xs text-text-muted">
                                {apt.location || 'The Anchor'}
                                {interviewerName ? ` · Interviewer: ${interviewerName}` : ''}
                                {` · Calendar: ${calendarSyncLabel(apt.calendar_sync_status)}`}
                              </p>
                              {apt.outcome && <p className="text-xs text-text-muted">Outcome: {apt.outcome}</p>}
                              {aptScorecards.map((sc: any) => (
                                <p key={sc.id} className="text-xs text-text-muted">
                                  Scorecard: {sc.recommendation?.replaceAll('_', ' ') || 'recorded'}
                                  {sc.overall_rating ? ` · ${sc.overall_rating}/5` : ''}
                                  {sc.comments ? ` · ${sc.comments}` : ''}
                                </p>
                              ))}
                              {permissions.canEdit && !apt.archived_at && (
                                <details className="mt-1" open={awaitingOutcome}>
                                  <summary className="cursor-pointer rounded-sm text-xs font-medium text-primary focus-visible:outline-hidden focus-visible:shadow-ring">
                                    {awaitingOutcome ? 'Record Outcome' : 'Manage'}
                                  </summary>
                                  <div className="mt-2 space-y-3 border-t border-border pt-3">
                                    <form action={submitOutcomeForm} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                      <input type="hidden" name="appointment_id" value={apt.id} />
                                      <Field label="Outcome">
                                        <Select name="status" defaultValue={apt.status}>
                                          <option value="scheduled">Scheduled</option>
                                          <option value="completed">Completed</option>
                                          <option value="no_show">No-show</option>
                                          <option value="cancelled">Cancelled</option>
                                        </Select>
                                      </Field>
                                      <Field label="Rating">
                                        <Select name="outcome_rating" defaultValue={apt.outcome_rating ?? ''}>
                                          <option value="">Rating</option>
                                          <option value="1">1</option>
                                          <option value="2">2</option>
                                          <option value="3">3</option>
                                          <option value="4">4</option>
                                          <option value="5">5</option>
                                        </Select>
                                      </Field>
                                      <Checkbox className="sm:col-span-2" name="meal_provided" defaultChecked={apt.meal_provided === true} label="Meal provided" />
                                      <div className="sm:col-span-2">
                                        <Field label="Notes">
                                          <Textarea name="outcome" defaultValue={apt.outcome ?? ''} rows={2} />
                                        </Field>
                                      </div>
                                      <FormFooter className="sm:col-span-2">
                                        <SubmitButton variant="secondary">Save Outcome</SubmitButton>
                                      </FormFooter>
                                    </form>
                                    <div className="flex flex-wrap gap-2 border-t border-border pt-3">
                                      {rescheduleSlots.length > 0 && (
                                        <ActionFeedbackForm
                                          action={rescheduleAppointmentFormAction}
                                          className="flex flex-wrap gap-2"
                                          successMessage="Appointment rescheduled."
                                          onSuccess={() => router.refresh()}
                                        >
                                          <input type="hidden" name="appointment_id" value={apt.id} />
                                          <Select name="slot_id" className="w-48" aria-label="Reschedule slot">
                                            {rescheduleSlots.map((slot: any) => (
                                              <option key={slot.id} value={slot.id}>{formatSlotDateTime(slot.starts_at)}</option>
                                            ))}
                                          </Select>
                                          <SubmitButton variant="secondary">Reschedule</SubmitButton>
                                        </ActionFeedbackForm>
                                      )}
                                      <ActionFeedbackForm
                                        action={cancelAppointmentFormAction}
                                        className="flex flex-wrap gap-2"
                                        confirmTitle="Cancel Appointment"
                                        confirmTone="danger"
                                        confirmMessage="Cancel this appointment and notify the candidate if configured?"
                                        confirmLabel="Cancel Appointment"
                                        cancelLabel="Keep Appointment"
                                        successMessage="Appointment cancelled."
                                        onSuccess={() => router.refresh()}
                                      >
                                        <input type="hidden" name="appointment_id" value={apt.id} />
                                        <Input name="reason" placeholder="Cancel reason" aria-label="Cancel reason" className="w-40" />
                                        <SubmitButton variant="secondary">Cancel Appointment</SubmitButton>
                                      </ActionFeedbackForm>
                                    </div>
                                  </div>
                                </details>
                              )}
                              </div>
                            </Card>
                          )
                        })}
                      </div>

                      <div className="space-y-2">
                        <p className={SUB_LABEL}>Interview booking link</p>
                        {!candidateHasEmail && permissions.canSend && (
                          <p className="text-xs text-text-muted">Add an email address before sending a booking link.</p>
                        )}
                        <div className="flex flex-wrap gap-2">
                          {permissions.canSend && candidateHasEmail && canSendInterviewBooking && (
                            <ActionFeedbackForm
                              action={bookingInviteFormAction}
                              successMessage={interviewInviteSent ? 'Interview booking link resent.' : 'Interview booking link sent.'}
                              confirmTitle={interviewInviteSent ? 'Resend Interview Booking Link' : undefined}
                              confirmMessage={interviewInviteSent ? 'An interview invite has already been sent. Send another booking link?' : undefined}
                              confirmLabel="Resend"
                              onSuccess={() => router.refresh()}
                            >
                              <input type="hidden" name="application_id" value={selectedApplication.id} />
                              <input type="hidden" name="type" value="interview" />
                              <SubmitButton variant={interviewInviteSent ? 'secondary' : 'primary'}>
                                {interviewInviteSent ? 'Resend Interview Booking Link' : 'Send Interview Booking Link'}
                              </SubmitButton>
                            </ActionFeedbackForm>
                          )}
                        </div>
                        <p className="text-xs text-text-muted">
                          Trials are not booked by the candidate. Schedule one below and they get a
                          confirmation with the time, what to wear and a calendar invite.
                        </p>
                      </div>
                      {canScheduleInterviewForCandidate && (
                        <Card variant="secondary">
                          <CardHeader title="Schedule Interview for Candidate" />
                          <CardBody className="space-y-2">
                          {selectedApplicationOpenInterviewSlots.length === 0 && (
                            <p className="text-xs text-text-muted">No open interview slots available.</p>
                          )}
                          <ActionFeedbackForm
                            action={scheduleInterviewFormAction}
                            className="flex flex-wrap items-center gap-2"
                            successMessage="Interview scheduled."
                            confirmTitle="Schedule Interview"
                            confirmLabel="Schedule"
                            confirmMessage={`Schedule an interview for ${candidateName(selectedApplication.candidate)}? They'll get a confirmation email with a calendar invite.`}
                            onSuccess={() => router.refresh()}
                          >
                            <input type="hidden" name="application_id" value={selectedApplication.id} />
                            <Select
                              name="slot_id"
                              className="w-72"
                              aria-label="Interview slot to schedule"
                              disabled={selectedApplicationOpenInterviewSlots.length === 0}
                            >
                              {selectedApplicationOpenInterviewSlots.map((slot: any) => (
                                <option key={slot.id} value={slot.id}>
                                  {formatSlotOptionLabel(slot)}
                                </option>
                              ))}
                            </Select>
                            <SubmitButton
                              variant={selectedApplicationStatus === 'interview_invited' ? 'primary' : 'secondary'}
                              disabled={selectedApplicationOpenInterviewSlots.length === 0}
                            >
                              Schedule Interview
                            </SubmitButton>
                          </ActionFeedbackForm>
                          </CardBody>
                        </Card>
                      )}
                      {canScheduleTrialForCandidate && (
                        <Card variant="secondary">
                          <CardHeader title="Schedule Trial Shift for Candidate" />
                          <CardBody className="space-y-2">
                          {selectedApplicationOpenTrialSlots.length === 0 && (
                            <p className="text-xs text-text-muted">No open trial shift slots available.</p>
                          )}
                          <ActionFeedbackForm
                            action={scheduleTrialFormAction}
                            className="flex flex-wrap items-center gap-2"
                            successMessage="Trial shift scheduled."
                            confirmTitle="Schedule Trial Shift"
                            confirmLabel="Schedule"
                            confirmMessage={`Schedule a trial shift for ${candidateName(selectedApplication.candidate)}? They'll get a confirmation email with a calendar invite.`}
                            onSuccess={() => router.refresh()}
                          >
                            <input type="hidden" name="application_id" value={selectedApplication.id} />
                            <Select
                              name="slot_id"
                              className="w-72"
                              aria-label="Trial shift slot to schedule"
                              disabled={selectedApplicationOpenTrialSlots.length === 0}
                            >
                              {selectedApplicationOpenTrialSlots.map((slot: any) => (
                                <option key={slot.id} value={slot.id}>
                                  {formatSlotOptionLabel(slot)}
                                </option>
                              ))}
                            </Select>
                            <SubmitButton
                              variant={selectedApplicationStatus === 'trial_offered' ? 'primary' : 'secondary'}
                              disabled={selectedApplicationOpenTrialSlots.length === 0}
                            >
                              Schedule Trial Shift
                            </SubmitButton>
                          </ActionFeedbackForm>
                          </CardBody>
                        </Card>
                      )}

                      {/* The end of the pipeline belongs on the pipeline tab, not only in
                          the action bar, which surfaces it as the primary action once an
                          offer is out. */}
                      {permissions.canManage && (
                        <Card variant="secondary">
                          <CardHeader title="Hire" />
                          <CardBody className="space-y-2">
                          {candidateHasEmail ? (
                            <>
                              <p className="text-sm text-text-muted">
                                Creates an employee invite and links it to this application.
                              </p>
                              <Button
                                type="button"
                                size="sm"
                                variant={selectedApplicationStatus === 'offered' ? 'primary' : 'secondary'}
                                icon={<Icon name="userPlus" size={16} />}
                                onClick={() => setHireDialogOpen(true)}
                              >
                                Create Employee Invite
                              </Button>
                            </>
                          ) : (
                            <p className="text-sm text-text-muted">Add an email address before creating an employee invite.</p>
                          )}
                          </CardBody>
                        </Card>
                      )}

                      <div className="space-y-2">
                        <p className={SUB_LABEL}>Stage history</p>
                        {selectedApplicationEvents.length === 0 && (
                          <Empty size="sm" title="No stage changes recorded yet" />
                        )}
                        {selectedApplicationEvents.map((event: any) => (
                          <Card key={event.id} variant="secondary" padding="sm">
                            <p className="text-sm font-medium text-text-strong">{statusLabel(event.to_status)}</p>
                            {event.note && <p className="whitespace-pre-wrap text-xs text-text">{event.note}</p>}
                            <p className="text-xs text-text-muted">{formatSlotDateTime(event.created_at)}</p>
                          </Card>
                        ))}
                      </div>
                    </div>
                  )}

                  {drawerTab === 'messages' && (
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <p className={SUB_LABEL}>Email composer</p>
                        {permissions.canSend ? (
                          <div className="flex flex-wrap gap-2">
                            {['interview_invite', 'concerns_follow_up', 'rejection', 'already_considered', 'offer'].map(type => (
                              <Button
                                key={type}
                                type="button"
                                size="sm"
                                variant="secondary"
                                icon={<Icon name="sparkles" size={16} />}
                                onClick={() => draftEmail(selectedApplication.id, type)}
                              >
                                Draft {titleCase(type)}
                              </Button>
                            ))}
                          </div>
                        ) : (
                          <p className="text-sm text-text-muted">You do not have permission to send recruitment emails.</p>
                        )}
                        {emailDraft?.error && <p className="text-xs text-danger-fg">{emailDraft.error}</p>}
                        <ActionStateMessage state={emailSendState} />
                        {emailDraft && !emailDraft.error && (
                          <form key={emailDraft.runId ?? emailDraft.type} action={sendDecisionEmail} className="space-y-2">
                            <input type="hidden" name="application_id" value={selectedApplication.id} />
                            {emailDraft.runId && <input type="hidden" name="ai_run_id" value={emailDraft.runId} />}
                            <Select name="type" defaultValue={emailDraft.type} label="Email type">
                              <option value="interview_invite">Interview invite</option>
                              <option value="concerns_follow_up">Concerns follow-up</option>
                              <option value="rejection">Rejection</option>
                              <option value="already_considered">Already considered</option>
                              <option value="offer">Offer</option>
                            </Select>
                            <Input name="subject" defaultValue={emailDraft.subject} label="Subject" />
                            <Textarea name="body" defaultValue={emailDraft.body} rows={6} label="Body" />
                            <Input name="offer_terms" placeholder="Offer terms if sending an offer" label="Offer terms" />
                            {duplicateEmailWarning && (
                              <Alert tone="warning">{duplicateEmailWarning}</Alert>
                            )}
                            <FormFooter>
                              <SubmitButton>Send Reviewed Email</SubmitButton>
                            </FormFooter>
                          </form>
                        )}
                      </div>

                      {/* The full thread, bodies included. `final_body` was already loaded
                          with the drawer's data but used to be readable only from the
                          dashboard's global Communications tab. */}
                      <div className="space-y-2">
                        <p className={SUB_LABEL}>Sent to this candidate</p>
                        {selectedApplicationAllCommunications.length === 0 && (
                          <Empty size="sm" title="Nothing has been sent to this candidate yet" />
                        )}
                        {selectedApplicationAllCommunications.map((communication: any, index: number) => (
                          <Card key={communication.id} variant="secondary" padding="sm">
                          <details open={index === 0}>
                            <summary className="cursor-pointer rounded-sm focus-visible:outline-hidden focus-visible:shadow-ring">
                              <span className="text-sm font-medium text-text-strong">{communication.subject || communication.type?.replaceAll('_', ' ') || communication.channel}</span>
                              <Badge tone={messageDeliveryStatusTone(communication.delivery_status)} size="sm" className="ml-2">
                                {messageDeliveryStatusLabel(communication.delivery_status)}
                              </Badge>
                              <span className="ml-2 text-xs text-text-muted">
                                {communication.type?.replaceAll('_', ' ')} · {formatDateTime(communication.sent_at || communication.created_at)}
                              </span>
                            </summary>
                            <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap border-t border-border pt-2 text-sm text-text">{communication.final_body}</pre>
                            {permissions.canSend && !['sent', 'queued'].includes(communication.delivery_status) && (
                              <ActionFeedbackForm
                                action={retryCommunicationFormAction}
                                className="mt-2"
                                confirmTitle="Retry Send"
                                confirmMessage="Try sending this message again?"
                                confirmLabel="Retry"
                                successMessage="Communication retry queued."
                                onSuccess={() => router.refresh()}
                              >
                                <input type="hidden" name="communication_id" value={communication.id} />
                                <SubmitButton variant="secondary">Retry Send</SubmitButton>
                              </ActionFeedbackForm>
                            )}
                          </details>
                          </Card>
                        ))}
                      </div>
                    </div>
                  )}

                  {drawerTab === 'notes' && (
                    <div className="space-y-4">
                      {permissions.canEdit && (
                        <form action={addNoteAction} className="space-y-2">
                          <input type="hidden" name="candidate_id" value={selectedApplication.candidate_id} />
                          <input type="hidden" name="application_id" value={selectedApplication.id} />
                          <Textarea name="content" label="Add a note" placeholder="Add an internal note, date-stamped and visible to recruitment staff" rows={2} />
                          <FormFooter start={<ActionStateMessage state={addNoteState} />}>
                            <SubmitButton variant="secondary">Add Note</SubmitButton>
                          </FormFooter>
                        </form>
                      )}
                      {/* What people wrote comes first. The machine trail is real but noisy,
                          so it sits behind a toggle rather than burying the notes. */}
                      <div className="space-y-2">
                        <p className={SUB_LABEL}>Notes</p>
                        {candidateTrailEvents.notes.length === 0 && <Empty size="sm" title="No notes yet" />}
                        {candidateTrailEvents.notes.map(ev => (
                          <Card key={ev.key} variant="secondary" padding="sm">
                            <p className="whitespace-pre-wrap text-sm text-text">{ev.detail}</p>
                            <p className="mt-1 text-xs text-text-muted">{formatSlotDateTime(ev.at)}{ev.actor ? ` · ${ev.actor}` : ''}</p>
                          </Card>
                        ))}
                      </div>
                      <Card variant="secondary">
                      <details>
                        <summary className="cursor-pointer rounded-sm text-sm font-medium text-primary focus-visible:outline-hidden focus-visible:shadow-ring">
                          Show System Activity ({candidateTrailEvents.system.length})
                        </summary>
                        <div className="mt-2 space-y-2 border-t border-border pt-3">
                          {candidateTrailEvents.system.length === 0 && <Empty size="sm" title="No activity yet" />}
                          {candidateTrailEvents.system.map(ev => (
                            <Card key={ev.key} padding="sm">
                              <p className="text-sm font-medium text-text-strong">{ev.title}</p>
                              {ev.detail && <p className="whitespace-pre-wrap text-xs text-text">{ev.detail}</p>}
                              <p className="text-xs text-text-muted">{formatSlotDateTime(ev.at)}{ev.actor ? ` · ${ev.actor}` : ''}</p>
                            </Card>
                          ))}
                        </div>
                      </details>
                      </Card>
                    </div>
                  )}
                  {/* The written offer, sent and signed through the shared signing feature. It
                      appears once an offer has been decided, and stays for the record after. */}
                  {selectedApplication && ['offered', 'hired'].includes(selectedApplicationStatus) && (
                    <RecruitmentOfferPanel
                      applicationId={selectedApplication.id}
                      candidateName={candidateName(selectedApplication.candidate)}
                      canSendNow={selectedApplicationStatus === 'offered'}
                      canSend={permissions.canEdit}
                    />
                  )}
                  {/* DS Modals rendered inside the drawer, so Headless UI stacks them as nested
                      dialogs (like the ConfirmDialog below). Their buttons sit in the footer and
                      submit the form in the body through its id; the form reports its pending
                      state so the footer button shows it. */}
                  {hireDialogOpen && selectedApplication && (
                    <Modal
                      open
                      onClose={() => setHireDialogOpen(false)}
                      title="Create Employee Invite"
                      description={`Creates an employee invite for ${candidateName(selectedApplication.candidate)} and links it to this application.`}
                      width="md"
                      footer={
                        <>
                          <Button type="button" variant="secondary" onClick={() => setHireDialogOpen(false)} disabled={hirePending}>Cancel</Button>
                          <SubmitButton form="recruitment-hire-form" loading={hirePending}>Create Employee Invite</SubmitButton>
                        </>
                      }
                    >
                      <ActionFeedbackForm
                        id="recruitment-hire-form"
                        action={hireFormAction}
                        className="space-y-3"
                        successMessage="Employee invite created."
                        onSuccess={() => { setHireDialogOpen(false); router.refresh() }}
                        onPendingChange={setHirePending}
                      >
                        <input type="hidden" name="application_id" value={selectedApplication.id} />
                        <Field label="Job title for the employee invite">
                          <Input name="job_title" placeholder="e.g. Bar and floor team member" />
                        </Field>
                      </ActionFeedbackForm>
                    </Modal>
                  )}

                  {stageDialogOpen && selectedApplication && (
                    <Modal
                      open
                      onClose={() => setStageDialogOpen(false)}
                      title="Change Stage Manually"
                      description="Use this only when the normal actions do not fit. It records a status change with no email to the candidate."
                      width="md"
                      footer={
                        <>
                          <Button type="button" variant="secondary" onClick={() => setStageDialogOpen(false)} disabled={stagePending}>Cancel</Button>
                          <SubmitButton form="recruitment-stage-form" loading={stagePending}>Change Stage</SubmitButton>
                        </>
                      }
                    >
                      <ActionFeedbackForm
                        id="recruitment-stage-form"
                        action={statusFormAction}
                        className="space-y-3"
                        successMessage="Stage saved."
                        onSuccess={() => { setStageDialogOpen(false); router.refresh() }}
                        onPendingChange={setStagePending}
                      >
                        <input type="hidden" name="application_id" value={selectedApplication.id} />
                        <input type="hidden" name="note" value="Status changed manually" />
                        <Field label="Stage">
                          <Select name="status" defaultValue={selectedApplication.status}>
                            {statusOptions.map(status => (
                              <option key={status} value={status}>{statusLabel(status)}</option>
                            ))}
                          </Select>
                        </Field>
                      </ActionFeedbackForm>
                    </Modal>
                  )}

                  <ConfirmDialog
                    open={Boolean(pendingBarAction)}
                    onClose={() => setPendingBarAction(null)}
                    onConfirm={runPendingBarAction}
                    title={pendingBarAction?.title ?? 'Confirm Action'}
                    message={pendingBarAction?.message ?? ''}
                    confirmLabel={pendingBarAction?.confirmLabel ?? 'Confirm'}
                    // Status moves, booking links, a re-score and archive (which Restore undoes):
                    // none is destructive.
                    tone="primary"
                  />

                  {decisionDialog && selectedApplication && (
                    <Modal
                      open
                      onClose={() => setDecisionDialog(null)}
                      title={DECISION_CONFIG[decisionDialog.decision].confirm}
                      width="md"
                      footer={
                        <>
                          <Button type="button" variant="secondary" onClick={() => setDecisionDialog(null)} disabled={decisionPending}>Cancel</Button>
                          <SubmitButton
                            form="recruitment-decision-form"
                            variant={DECISION_CONFIG[decisionDialog.decision].danger ? 'danger' : 'primary'}
                            loading={decisionPending}
                          >
                            {DECISION_CONFIG[decisionDialog.decision].confirm}
                          </SubmitButton>
                        </>
                      }
                    >
                        <form id="recruitment-decision-form" action={decisionFormAction} className="space-y-3">
                          <input type="hidden" name="application_id" value={selectedApplication.id} />
                          <input type="hidden" name="decision" value={decisionDialog.decision} />
                          <Textarea name="reason" rows={2} label="Internal reason" placeholder="Why? (internal only, saved as a note)" />
                          {DECISION_CONFIG[decisionDialog.decision].template && (
                            <Card variant="secondary">
                              <CardHeader
                                title="Email to Candidate"
                                action={
                                  <Checkbox
                                    name="send_email"
                                    label="Send email"
                                    checked={decisionSendEmail}
                                    disabled={!candidateHasEmail}
                                    onChange={checked => setDecisionSendEmail(checked)}
                                  />
                                }
                              />
                              <CardBody className="space-y-2">
                                {!candidateHasEmail && <p className="text-xs text-text-muted">No email on file: the decision will be recorded without emailing.</p>}
                                {decisionLoadingPreview ? (
                                  <PageLoading inline label="Loading proposed email" className="py-6" />
                                ) : (
                                  <>
                                    <Input name="email_subject" value={decisionEmail.subject} onChange={e => setDecisionEmail(prev => ({ ...prev, subject: e.target.value }))} placeholder="Subject" aria-label="Email subject" />
                                    <Textarea name="email_body" rows={6} value={decisionEmail.body} onChange={e => setDecisionEmail(prev => ({ ...prev, body: e.target.value }))} placeholder="Email body" aria-label="Email body" />
                                    <Button type="button" size="xs" variant="secondary" icon={<Icon name="sparkles" size={16} />} onClick={improveDecisionEmailWithAi}>Improve with AI</Button>
                                  </>
                                )}
                              </CardBody>
                            </Card>
                          )}
                          <ActionStateMessage state={decisionState} />
                        </form>
                    </Modal>
                  )}
                </div>
              )}
            </Drawer>

            {activeTab === 'applications' && permissions.canCreate && (
              <Card>
                <CardHeader title="New Application" />
                <CardBody>
                  <form action={applicationAction} className="grid grid-cols-1 gap-4 md:grid-cols-4">
                    <Input name="first_name" label="First name" placeholder="First name" />
                    <Input name="last_name" label="Last name" placeholder="Last name" />
                    <Input name="email" type="email" label="Email" placeholder="Email" />
                    <Input name="phone" label="Phone" placeholder="Phone" />
                    <Select name="job_posting_id" label="Posting">
                      <option value="">Talent pool</option>
                      {postings.map((posting: any) => (
                        <option key={posting.id} value={posting.id}>{posting.title}</option>
                      ))}
                    </Select>
                    <Input name="start_availability" label="Start availability" placeholder="Start availability" />
                    <div className="md:col-span-2">
                      <Input name="cv" type="file" label="CV" accept=".pdf,.doc,.docx,.txt,.rtf,.odt" className="py-1.5" />
                    </div>
                    <div className="md:col-span-4">
                      <Textarea name="cover_note" label="Cover note" placeholder="Cover note" rows={3} />
                    </div>
                    <Checkbox name="sms_consent" defaultChecked label="SMS consent" />
                    <input type="hidden" name="sms_consent" value="false" />
                    <Checkbox name="future_recruitment_consent" defaultChecked label="Future recruitment consent" />
                    <input type="hidden" name="future_recruitment_consent" value="false" />
                    <FormFooter className="md:col-span-4" start={<ActionStateMessage state={applicationState} />}>
                      <Button type="submit" variant="primary">Create Application</Button>
                    </FormFooter>
                  </form>
                </CardBody>
              </Card>
            )}
          </>
        )}

        {activeTab === 'postings' && (
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader title="Postings" />
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Posting</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Visibility</TableHead>
                      <TableHead>Closes</TableHead>
                      <TableHead>Version</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {postings.map((posting: any) => (
                      <TableRow
                        key={posting.id}
                        className={selectedPosting?.id === posting.id ? 'bg-primary-soft' : ''}
                      >
                        <TableCell className="align-top whitespace-normal">
                          <Button
                            type="button"
                            variant="link"
                            className="whitespace-normal text-left"
                            onClick={() => openPostingDetail(posting)}
                          >
                            {posting.title}
                          </Button>
                          <p className="text-xs text-text-muted">{posting.slug}</p>
                        </TableCell>
                        <TableCell className="align-top">{posting.status}</TableCell>
                        <TableCell className="align-top">{postingVisibilityText(posting)}</TableCell>
                        <TableCell className="align-top">{formatDateOnly(posting.application_closing_date)}</TableCell>
                        <TableCell className="align-top">v{posting.version}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {postings.length === 0 && <Empty size="sm" title="No postings yet" />}
            </Card>

            {selectedPostingId && (
              <RecruitmentPostingDrawer
                permissions={permissions}
                postingDrawerOpen={postingDrawerOpen}
                postingDuplicateAction={postingDuplicateAction}
                postingDuplicateState={postingDuplicateState}
                postingUpdateAction={postingUpdateAction}
                postingUpdateState={postingUpdateState}
                postings={postings}
                selectedPosting={selectedPosting}
                setPostingDrawerOpen={setPostingDrawerOpen}
              />
            )}

            {permissions.canCreate && (
              <Card>
                <CardHeader title="New Posting" />
                <CardBody>
                  <form action={postingAction} className="space-y-3">
                    <Field label="Job title">
                      <Input name="title" required />
                    </Field>
                    <Field label="Website slug" hint="Lowercase letters, numbers and hyphens only.">
                      <Input name="slug" required />
                    </Field>
                    <Field label="Role type">
                      <Select name="role_type" defaultValue="either">
                        <option value="bar">Bar</option>
                        <option value="kitchen">Kitchen</option>
                        <option value="either">Either</option>
                        <option value="management">Management</option>
                        <option value="other">Other</option>
                      </Select>
                    </Field>
                    <Field label="Employment type">
                      <Select name="employment_type" defaultValue="part_time">
                        <option value="full_time">Full time</option>
                        <option value="part_time">Part time</option>
                        <option value="casual">Casual</option>
                      </Select>
                    </Field>
                    <Field label="Status">
                      <Select name="status" defaultValue="draft">
                        <option value="draft">Draft</option>
                        <option value="open">Open</option>
                        <option value="closed">Closed</option>
                        <option value="archived">Archived</option>
                      </Select>
                    </Field>
                    <Field label="Positions available">
                      <Input name="positions_available" type="number" min="1" defaultValue="1" />
                    </Field>
                    <Field label="Application closing date" hint="The last date applicants can apply. Leave blank if there is no date yet.">
                      <Input name="application_closing_date" type="date" />
                    </Field>
                    <Field label="Website description">
                      <Textarea name="description" required rows={4} />
                    </Field>
                    <Field label="Website requirements">
                      <Textarea name="requirements" required rows={4} />
                    </Field>
                    <Field label="AI scoring notes" hint="Internal guidance only. Applicants do not see this.">
                      <Textarea name="ai_scoring_notes" rows={3} />
                    </Field>
                    <Checkbox name="is_public" label="Public on website" />
                    <FormFooter start={<ActionStateMessage state={postingState} />}>
                      <Button type="submit" variant="primary">Create Posting</Button>
                    </FormFooter>
                  </form>
                </CardBody>
              </Card>
            )}
          </div>
        )}

        {activeTab === 'schedule' && (
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader
                title="Slots"
                action={<Checkbox label="Show archived" checked={showArchived} onChange={setShowArchived} />}
              />
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Type</TableHead>
                      <TableHead>Opens</TableHead>
                      <TableHead>Closes</TableHead>
                      <TableHead>Location</TableHead>
                      <TableHead>Status</TableHead>
                      {permissions.canEdit && <TableHead>Actions</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredSlots.map((slot: any) => (
                      <TableRow key={slot.id} className={slot.archived_at ? 'opacity-60' : ''}>
                        <TableCell>
                          <Button type="button" variant="link" className="whitespace-normal text-left" onClick={() => openSlotDetail(slot)}>
                            {slot.type.replaceAll('_', ' ')}
                          </Button>
                        </TableCell>
                        <TableCell>{formatSlotDateTime(slot.starts_at)}</TableCell>
                        <TableCell>{formatSlotDateTime(slot.ends_at)}</TableCell>
                        <TableCell>{slot.location}</TableCell>
                        <TableCell>{slot.archived_at ? 'archived' : slot.status}</TableCell>
                        {permissions.canEdit && (
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-2">
                              {!slot.archived_at && slot.status === 'open' && (
                                <>
                                  <Button type="button" size="sm" variant="secondary" onClick={() => openSlotDetail(slot)}>
                                    Edit
                                  </Button>
                                  <ActionFeedbackForm
                                    action={cancelSlotFormAction}
                                    confirmTitle="Delete Slot"
                                    confirmTone="danger"
                                    confirmMessage="Delete this slot? It will no longer be available for booking."
                                    confirmLabel="Delete"
                                    successMessage="Slot deleted."
                                    onSuccess={() => router.refresh()}
                                  >
                                    <input type="hidden" name="slot_id" value={slot.id} />
                                    <SubmitButton variant="danger">Delete</SubmitButton>
                                  </ActionFeedbackForm>
                                </>
                              )}
                              {!slot.archived_at && slot.status === 'booked' && (
                                <Button type="button" size="sm" variant="secondary" onClick={() => openBookedSlotAppointment(slot)}>
                                  Manage Booking
                                </Button>
                              )}
                              {slot.archived_at && (
                                <ActionFeedbackForm
                                  action={restoreSlotFormAction}
                                  confirmTitle="Restore Slot"
                                  confirmMessage="Restore this slot?"
                                  confirmLabel="Restore"
                                  successMessage="Slot restored."
                                  onSuccess={() => router.refresh()}
                                >
                                  <input type="hidden" name="slot_id" value={slot.id} />
                                  <SubmitButton variant="secondary">Restore</SubmitButton>
                                </ActionFeedbackForm>
                              )}
                            </div>
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {filteredSlots.length === 0 && (
                  <Empty size="sm" title="No slots to show" />
                )}
            </Card>

            {permissions.canCreate && (
              <Card>
                <CardHeader title="New Slot" />
                <CardBody>
                  <form action={slotAction} className="space-y-3">
                    <Select name="type" defaultValue="interview" label="Type">
                      <option value="interview">Interview</option>
                      <option value="trial_shift">Trial shift</option>
                    </Select>
                    <SlotDateTimeInput
                      name="starts_at"
                      label="Opens"
                      value={newSlotStartsAt}
                      onChange={(value) => {
                        setNewSlotStartsAt(value)
                        setNewSlotEndsAt(addDurationToDateTimeParts(value, DEFAULT_SLOT_DURATION_MS))
                      }}
                    />
                    <SlotDateTimeInput
                      name="ends_at"
                      label="Closes"
                      value={newSlotEndsAt}
                      onChange={setNewSlotEndsAt}
                    />
                    <Input name="location" defaultValue="The Anchor" label="Location" />
                    <FormFooter start={<ActionStateMessage state={slotState} />}>
                      <Button type="submit" variant="primary">Create Slot</Button>
                    </FormFooter>
                  </form>
                </CardBody>
              </Card>
            )}

            <Card className="xl:col-span-3">
              <CardHeader title="Appointments" />
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Candidate</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>When</TableHead>
                      <TableHead>Calendar</TableHead>
                      <TableHead>Outcome</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredAppointments.map((appointment: any) => (
                      <TableRow key={appointment.id} className={appointment.archived_at ? 'opacity-60' : ''}>
                        <TableCell className="align-top whitespace-normal">
                          <Button type="button" variant="link" className="whitespace-normal text-left" onClick={() => openAppointmentDetail(appointment)}>
                            {candidateName(appointment.candidate)}
                          </Button>
                          <p className="text-xs text-text-muted">{appointment.application?.job_posting?.title || 'Talent pool'}</p>
                        </TableCell>
                        <TableCell className="align-top">{appointment.type?.replaceAll('_', ' ')}</TableCell>
                        <TableCell className="align-top">{formatDateTime(appointment.scheduled_start)}</TableCell>
                        <TableCell className="align-top whitespace-normal">
                          <span className="text-xs text-text-muted">{appointment.calendar_sync_status}</span>
                          {appointment.calendar_last_error && <p className="max-w-xs truncate text-xs text-danger-fg">{appointment.calendar_last_error}</p>}
                        </TableCell>
                        <TableCell className="align-top whitespace-normal">
                          {permissions.canEdit ? (
                            <Button type="button" size="sm" variant="secondary" onClick={() => openAppointmentDetail(appointment)}>
                              Open
                            </Button>
                          ) : appointment.status}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {filteredAppointments.length === 0 && (
                  <Empty size="sm" title="No appointments to show" />
                )}
            </Card>
          </div>
        )}

        {selectedSlotId && (
          <RecruitmentSlotDrawer
            cancelSlotFormAction={cancelSlotFormAction}
            openAppointmentDetail={openAppointmentDetail}
            permissions={permissions}
            restoreSlotFormAction={restoreSlotFormAction}
            selectedSlot={selectedSlot}
            selectedSlotAppointment={selectedSlotAppointment}
            setSlotDrawerOpen={setSlotDrawerOpen}
            slotDrawerOpen={slotDrawerOpen}
            slotUpdateAction={slotUpdateAction}
            slotUpdateState={slotUpdateState}
          />
        )}

        {selectedAppointmentId && (
          <RecruitmentAppointmentDrawer
            appointmentDrawerOpen={appointmentDrawerOpen}
            archiveAppointmentFormAction={archiveAppointmentFormAction}
            cancelAppointmentFormAction={cancelAppointmentFormAction}
            permissions={permissions}
            rescheduleAppointmentFormAction={rescheduleAppointmentFormAction}
            restoreAppointmentFormAction={restoreAppointmentFormAction}
            scorecardAction={scorecardAction}
            scorecardState={scorecardState}
            scorecards={scorecards}
            selectedAppointment={selectedAppointment}
            setAppointmentDrawerOpen={setAppointmentDrawerOpen}
            slots={slots}
            submitOutcomeForm={submitOutcomeForm}
          />
        )}

        {activeTab === 'talent' && (
            <Card>
              <CardHeader title="Talent Pool" />
              <CardBody className="space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <SearchInput
                    value={talentSearch}
                    onChange={handleTalentSearch}
                    placeholder="Search name or email..."
                    aria-label="Search the talent pool"
                    className="w-full sm:w-80"
                  />
                    <Select
                      aria-label="Filter by CV status"
                      value={talentStatusFilter}
                      onChange={event => handleTalentStatusFilter(event.target.value)}
                      className="sm:w-44"
                      options={[
                        { value: '', label: 'All CV statuses' },
                        { value: 'done', label: 'Extracted' },
                        { value: 'failed', label: 'Extract failed' },
                        { value: 'no_cv', label: 'No CV text' },
                        { value: 'pending', label: 'Pending' },
                        { value: 'unsupported', label: 'Unsupported' },
                      ]}
                    />
                    <Select
                      aria-label="Filter by source"
                      value={talentSourceFilter}
                      onChange={event => handleTalentSourceFilter(event.target.value)}
                      className="sm:w-40"
                      options={[
                        { value: '', label: 'All sources' },
                        { value: 'manual_upload', label: 'Manual upload' },
                        { value: 'website', label: 'Website' },
                        { value: 'referral', label: 'Referral' },
                        { value: 'job_board', label: 'Job board' },
                        { value: 'other', label: 'Other' },
                      ]}
                    />
                </div>

                {clientMessage && <p className="text-xs text-text-muted">{clientMessage}</p>}
              </CardBody>

                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Candidate</TableHead>
                      <TableHead>CV</TableHead>
                      <TableHead>AI profile</TableHead>
                      <TableHead>Consent</TableHead>
                      <TableHead>Converted</TableHead>
                      <TableHead>Match</TableHead>
                      <TableHead>Erasure</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {talentCandidates.map((candidate: any) => (
                      <TableRow key={candidate.id}>
                        <TableCell className="align-top whitespace-normal">
                          <Button type="button" variant="link" className="whitespace-normal text-left" onClick={() => openTalentDetail(candidate)}>
                            {candidateName(candidate)}
                          </Button>
                          <p className="text-xs text-text-muted">{candidate.email}</p>
                        </TableCell>
                        <TableCell className="align-top">
                          <div className="flex items-center gap-2">
                            <Badge tone={recruitmentCvStatusTone(candidate.cv_extraction_status)}>
                              {candidate.cv_extraction_status?.replaceAll('_', ' ') ?? 'no cv'}
                            </Badge>
                            {candidate.cv_file_path && (
                              <Button type="button" size="xs" variant="secondary" onClick={() => openCv(candidate.id)}>
                                CV
                              </Button>
                            )}
                            {candidate.cv_file_path && ['failed', 'unsupported'].includes(candidate.cv_extraction_status) && permissions.canManage && (
                              <ActionFeedbackForm action={cvRetryFormAction} successMessage="CV retry queued.">
                                <input type="hidden" name="candidate_id" value={candidate.id} />
                                <Button type="submit" size="xs" variant="secondary">
                                  Retry CV
                                </Button>
                              </ActionFeedbackForm>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-md align-top whitespace-normal">
                          <p className="line-clamp-2 text-xs text-text">{profileSummary(candidate) ?? '-'}</p>
                          <p className="mt-1 text-xs text-text-muted">Strengths: {textList(profileArray(candidate, 'strengths').slice(0, 3))}</p>
                          <p className="mt-1 text-xs text-text-muted">Fit: {roleFitSummary(candidate)}</p>
                        </TableCell>
                        <TableCell className="align-top">
                          <span className="text-xs text-text-muted">
                            SMS {candidate.sms_consent ? 'yes' : 'no'} · Future {candidate.future_recruitment_consent ? 'yes' : 'no'}
                          </span>
                        </TableCell>
                        <TableCell className="align-top">{candidate.converted_employee_id ? 'Yes' : 'No'}</TableCell>
                        <TableCell className="align-top">
                          {permissions.canManage && (
                            <ActionFeedbackForm action={matchFormAction} className="flex gap-2" successMessage="Candidate matched.">
                              <input type="hidden" name="candidate_id" value={candidate.id} />
                              <Select name="job_posting_id" className="w-36" aria-label="Posting to match">
                                {postings.map((posting: any) => (
                                  <option key={posting.id} value={posting.id}>{posting.title}</option>
                                ))}
                              </Select>
                              <SubmitButton variant="secondary">Match to Posting</SubmitButton>
                            </ActionFeedbackForm>
                          )}
                        </TableCell>
                        <TableCell className="align-top">
                          {permissions.canDelete && permissions.isSuperAdmin && !candidate.anonymised_at ? (
                            <ActionFeedbackForm
                              action={erasureFormAction}
                              className="flex gap-2"
                              confirmTitle="Erase Candidate"
                              confirmTone="danger"
                              confirmMessage="This permanently anonymises the candidate record. Continue?"
                              confirmLabel="Erase"
                              successMessage="Candidate erased."
                            >
                              <input type="hidden" name="candidate_id" value={candidate.id} />
                              <Input name="reason" placeholder="Reason" aria-label="Erasure reason" className="w-32" />
                              <SubmitButton variant="danger">Erase</SubmitButton>
                            </ActionFeedbackForm>
                          ) : candidate.anonymised_at ? 'Anonymised' : '-'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>

                {talentCandidates.length === 0 && (
                  talentLoading
                    ? <PageLoading inline label="Loading candidates" />
                    : <Empty size="sm" title="No candidates match these filters" />
                )}

                <TablePagination
                  page={talentPage}
                  totalPages={talentTotalPages}
                  totalItems={talentTotal}
                  pageSize={TALENT_PAGE_SIZE}
                  onPageChange={handleTalentPageChange}
                />
            </Card>
        )}

        {selectedTalentCandidateId && (
          <RecruitmentTalentDrawer
            candidateUpdateAction={candidateUpdateAction}
            candidateUpdateState={candidateUpdateState}
            cvRetryFormAction={cvRetryFormAction}
            erasureFormAction={erasureFormAction}
            matchFormAction={matchFormAction}
            openCv={openCv}
            permissions={permissions}
            postings={postings}
            selectedTalentCandidate={selectedTalentCandidate}
            setTalentDrawerOpen={setTalentDrawerOpen}
            talentDrawerOpen={talentDrawerOpen}
          />
        )}

        {activeTab === 'templates' && (
          <RecruitmentTemplatesTab
            templates={templates}
            templateAction={templateAction}
            templateState={templateState}
            canManage={permissions.canManage}
          />
        )}

        {activeTab === 'communications' && (
          <RecruitmentCommunicationsTab
            filteredCommunications={filteredCommunications}
            aiRuns={aiRuns}
            openCommunicationDetail={openCommunicationDetail}
          />
        )}

        {/* Mounted once a communication has been opened, so its code loads only then. */}
        {selectedCommunicationId && (
          <RecruitmentCommunicationDrawer
            open={communicationDrawerOpen && Boolean(selectedCommunication)}
            onClose={() => setCommunicationDrawerOpen(false)}
            selectedCommunication={selectedCommunication}
            canSend={permissions.canSend}
            retryCommunicationFormAction={retryCommunicationFormAction}
          />
        )}
    </PageLayout>
  )
}
