'use client'

import { useState, useCallback, useMemo, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import {
  Card,
  CardHeader,
  CardBody,
  PageLayout,
  StatGrid,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  toast,
} from '@/ds'
import { Checkbox, ConfirmDialog, Empty, Field, Fieldset, FormFooter, Input, Button, Badge, Alert, Stat, Modal, Textarea } from '@/ds'
import { Icon } from '@/ds/icons'
import {
  approveSessionAction,
  deleteSessionAction,
  lockSessionAction,
  setDailyTargetAction,
  unlockSessionAction,
  upsertAndSubmitSessionAction,
  upsertSessionAction,
  takeOverTillCashup,
  voidCashupSession,
} from '@/app/actions/cashing-up'
import { getMissingCashupDatesAction } from '@/app/actions/missing-cashups'
import { format, parseISO } from 'date-fns'
import { formatDateTimeInLondon } from '@/lib/dateUtils'
import type { CashupSalesCategory, CashupSession, CashupStatus, UpsertCashupSessionDTO } from '@/types/cashing-up'
import { CASHING_UP_DAILY_SUBTITLE, cashingUpLayout } from '../../_shared/nav'
import {
  cashVarianceAlertTone,
  cashVarianceTextClass,
  cashupSessionStatusTone,
} from '../../_shared/status-ui'
import { needsSalesGapNote, salesGapNoteMessage } from '@/lib/cashing-up/sales-gap'
import { CashupDayMoneyCard } from './CashupDayMoneyCard'

const DENOMINATIONS = [
  { value: 50, label: '£50' },
  { value: 20, label: '£20' },
  { value: 10, label: '£10' },
  { value: 5, label: '£5' },
  { value: 2, label: '£2' },
  { value: 1, label: '£1' },
  { value: 0.5, label: '50p' },
  { value: 0.2, label: '20p' },
  { value: 0.1, label: '10p' },
  { value: 0.05, label: '5p' },
  { value: 0.02, label: '2p' },
  { value: 0.01, label: '1p' },
]

/** cashup_sessions void columns (migration 20260725030000), not yet on the shared type. */
type CashupSessionWithVoid = CashupSession & {
  voided_at?: string | null
  voided_by?: string | null
  void_reason?: string | null
}

interface WeeklyRow {
  session_date: string
  status: string
  total_expected_amount?: number
  total_counted_amount?: number
  total_variance_amount?: number
  cash_counted_amount?: number
  non_cash_counted_amount?: number
  target_amount?: number
}

interface Props {
  siteId: string
  siteName: string
  sessionDate: string
  dailySummary: string | null
  dailyTarget: number
  weeklyData: WeeklyRow[]
  /** Why the week at a glance could not be loaded, if it could not. */
  weeklyError?: string
  existingSession: CashupSessionWithVoid | null
  /**
   * Trading dates with no cash-up. The page passes a promise so the year-long scan streams in
   * after the form rather than holding up the whole page; a plain array is used as it is.
   */
  missingDates: string[] | Promise<string[]>
  initialEditMode: boolean
}

const fmt = (num: number): string =>
  num.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** A counted figure the till sent, from the snapshot kept when the day was taken over (A16). */
const tillSnapshotCounted = (session: CashupSessionWithVoid, code: 'CASH' | 'CARD'): number =>
  Number(session.till_snapshot?.payment_breakdowns?.find((row) => row.payment_type_code === code)?.counted_amount ?? 0)

const dayName = (dateStr: string): string => {
  const d = new Date(dateStr + 'T12:00:00')
  return d.toLocaleDateString('en-GB', { weekday: 'short' })
}

const numberInputNoSpinnerClass =
  '[appearance:textfield] [&::-webkit-inner-spin-button]:m-0 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:m-0 [&::-webkit-outer-spin-button]:appearance-none'

// Compact height on desktop; bumped to a 44px tap target on mobile (sm:min-h-0 restores desktop).
const compactAmountInputClass = `${numberInputNoSpinnerClass} h-8 min-h-touch py-1 text-xs sm:min-h-0`

const amountInputValue = (value?: number | null): string => {
  if (!value) return ''
  return value.toString()
}

const getBreakdownValue = (
  session: CashupSession | null,
  code: string,
  field: 'countedAmount' | 'expectedAmount'
): number => {
  if (!session?.cashup_payment_breakdowns) return 0
  const bd = session.cashup_payment_breakdowns.find(
    (b) => b.payment_type_code === code
  )
  if (!bd) return 0
  return field === 'countedAmount' ? bd.counted_amount : bd.expected_amount
}

const getSalesBreakdownValue = (
  session: CashupSession | null,
  category: CashupSalesCategory
): number => {
  if (!session?.cashup_sales_breakdowns) return 0
  return session.cashup_sales_breakdowns.find((item) => item.sales_category === category)?.amount ?? 0
}

/**
 * On a day taken over from the till (A16), whether the denominations include the till float is stored
 * on the row (`till_count_includes_float`, set true at the take-over because the till's denominations
 * are the whole drawer) and shown as a tick box the manager can change (LA18). The screen takes the
 * float off for its own figures; the server works the saved cash figure out from the same choice and
 * the row's float, so a save never takes the float off twice. A row from before the column reads as
 * including the float, as the till sent it.
 */
const countIncludesFloatOf = (session: CashupSessionWithVoid | null): boolean =>
  session?.till_count_includes_float ?? true

const getCashValuesFromSession = (session: CashupSession | null): Record<string, string> => {
  const values: Record<string, string> = {}
  if (session?.cashup_cash_counts) {
    session.cashup_cash_counts.forEach((c) => {
      if (c.total_amount > 0) {
        values[c.denomination.toString()] = c.total_amount.toString()
      }
    })
  }
  return values
}

const shouldStartInEditMode = (session: CashupSessionWithVoid | null, requestedEditMode: boolean): boolean =>
  !session?.voided_at &&
  (!session || session.status === 'draft' || (requestedEditMode && session.status !== 'locked'))

export function DailyClient({
  siteId,
  sessionDate,
  dailySummary,
  dailyTarget,
  weeklyData,
  weeklyError,
  existingSession,
  missingDates: initialMissingDates,
  initialEditMode,
}: Props) {
  const router = useRouter()
  const [missingDates, setMissingDates] = useState<string[]>(() =>
    Array.isArray(initialMissingDates) ? initialMissingDates : []
  )

  const [cashValues, setCashValues] = useState<Record<string, string>>(() => getCashValuesFromSession(existingSession))
  const [cashExpected, setCashExpected] = useState(() => amountInputValue(getBreakdownValue(existingSession, 'CASH', 'expectedAmount')))
  const [cardTotal, setCardTotal] = useState(() => amountInputValue(getBreakdownValue(existingSession, 'CARD', 'countedAmount')))
  const [stripeTotal, setStripeTotal] = useState(() => amountInputValue(getBreakdownValue(existingSession, 'STRIPE', 'countedAmount')))
  const [onlineTotal, setOnlineTotal] = useState(() => amountInputValue(getBreakdownValue(existingSession, 'ONLINE', 'countedAmount')))
  const [drinksSales, setDrinksSales] = useState(() => amountInputValue(getSalesBreakdownValue(existingSession, 'drinks_sales')))
  const [foodSales, setFoodSales] = useState(() => amountInputValue(getSalesBreakdownValue(existingSession, 'food_sales')))
  const [otherSales, setOtherSales] = useState(() => amountInputValue(getSalesBreakdownValue(existingSession, 'other_sales')))
  const [notes, setNotes] = useState(existingSession?.notes || '')
  const [autoNotes, setAutoNotes] = useState(dailySummary || '')
  const [saving, setSaving] = useState(false)
  const [lastSaved, setLastSaved] = useState<string | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(existingSession?.id ?? null)
  const [currentStatus, setCurrentStatus] = useState<CashupStatus | null>(existingSession?.status ?? null)
  const [editMode, setEditMode] = useState(() => shouldStartInEditMode(existingSession, initialEditMode))
  const [targetAmount, setTargetAmount] = useState(() => dailyTarget.toString())
  const [savingTarget, setSavingTarget] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [voidedAt, setVoidedAt] = useState<string | null>(existingSession?.voided_at ?? null)
  const [voidReason, setVoidReason] = useState<string | null>(existingSession?.void_reason ?? null)
  const [showVoidConfirm, setShowVoidConfirm] = useState(false)
  const [voidReasonInput, setVoidReasonInput] = useState('')
  const [voiding, setVoiding] = useState(false)
  const isVoided = Boolean(voidedAt)
  const [showTakeOverConfirm, setShowTakeOverConfirm] = useState(false)
  const [takeOverReasonInput, setTakeOverReasonInput] = useState('')
  const [takingOver, setTakingOver] = useState(false)
  const [takeOverError, setTakeOverError] = useState<string | null>(null)
  const [countIncludesFloat, setCountIncludesFloat] = useState(() => countIncludesFloatOf(existingSession))
  // A day the till (OJ-EPOS) sent is read-only here, whatever its status and whatever `?edit=1`
  // says: the till's drawer count includes the float, so a save from this screen would change the
  // cash figure by the float and wipe the till's rows. The service refuses it too. To correct the
  // day, a manager takes it over by hand (A16): it then becomes a normal hand-entered draft, with
  // the till's figures kept in `till_snapshot`. Approve, lock, unlock and void work as for any day.
  const isTillSent = existingSession?.source === 'oj_epos'
  const takenOver = Boolean(existingSession?.till_taken_over_at)
  const isReadOnlyStatus = currentStatus !== null && currentStatus !== 'draft'
  const isLockedStatus = currentStatus === 'locked'
  const fieldsDisabled = isTillSent || isLockedStatus || isVoided || (isReadOnlyStatus && !editMode)

  useEffect(() => {
    if (Array.isArray(initialMissingDates)) {
      setMissingDates(initialMissingDates)
      return
    }
    let cancelled = false
    // A promise passed from a server page arrives as a React Flight thenable whose then()
    // returns nothing, so wrap it in a real Promise before chaining.
    Promise.resolve(initialMissingDates)
      .then(dates => {
        if (!cancelled) setMissingDates(dates)
      })
      .catch(() => {
        // Same as before streaming: an unreadable list shows no missing-dates alert.
        if (!cancelled) setMissingDates([])
      })
    return () => {
      cancelled = true
    }
  }, [initialMissingDates])

  const clearFormFields = useCallback(() => {
    setCashValues({})
    setCashExpected('')
    setCardTotal('')
    setStripeTotal('')
    setOnlineTotal('')
    setDrinksSales('')
    setFoodSales('')
    setOtherSales('')
    setNotes('')
    setAutoNotes('')
    setLastSaved(null)
    setSessionId(null)
    setCurrentStatus(null)
    setVoidedAt(null)
    setVoidReason(null)
    setEditMode(true)
  }, [])

  // The server page passes dailySummary for this date, and every date change is a router.push
  // to a fresh server render, so this effect is the only place autoNotes needs setting.
  // Do not re-fetch the summary on mount: it repeated the server's auth call and bookings reads.
  useEffect(() => {
    setCashValues(getCashValuesFromSession(existingSession))
    setCashExpected(amountInputValue(getBreakdownValue(existingSession, 'CASH', 'expectedAmount')))
    setCardTotal(amountInputValue(getBreakdownValue(existingSession, 'CARD', 'countedAmount')))
    setStripeTotal(amountInputValue(getBreakdownValue(existingSession, 'STRIPE', 'countedAmount')))
    setOnlineTotal(amountInputValue(getBreakdownValue(existingSession, 'ONLINE', 'countedAmount')))
    setDrinksSales(amountInputValue(getSalesBreakdownValue(existingSession, 'drinks_sales')))
    setFoodSales(amountInputValue(getSalesBreakdownValue(existingSession, 'food_sales')))
    setOtherSales(amountInputValue(getSalesBreakdownValue(existingSession, 'other_sales')))
    setNotes(existingSession?.notes || '')
    setAutoNotes(dailySummary || '')
    setLastSaved(null)
    setSessionId(existingSession?.id ?? null)
    setCurrentStatus(existingSession?.status ?? null)
    setVoidedAt(existingSession?.voided_at ?? null)
    setVoidReason(existingSession?.void_reason ?? null)
    setEditMode(shouldStartInEditMode(existingSession, initialEditMode))
    setCountIncludesFloat(countIncludesFloatOf(existingSession))
    setTargetAmount(dailyTarget.toString())
  }, [dailySummary, dailyTarget, existingSession, initialEditMode, sessionDate])

  const handleCashValueChange = (denomValue: number, inputValue: string) => {
    setCashValues(prev => ({ ...prev, [denomValue.toString()]: inputValue }))
  }

  // A till-sent day shows the till's own cash figure (the stored CASH counted amount). The
  // denominations are the whole drawer, float included, so their sum is not the takings.
  // On a day taken over, the float comes off only while the manager says the count includes it.
  const tillFloat = takenOver ? Number(existingSession?.till_float_amount ?? 0) : 0
  const floatTakenOffPence = takenOver && countIncludesFloat ? Math.round(tillFloat * 100) : 0
  const cashCountedTotal = useMemo(() => {
    if (isTillSent) return getBreakdownValue(existingSession, 'CASH', 'countedAmount')
    const drawer = DENOMINATIONS.reduce((total, denom) => {
      const val = parseFloat(cashValues[denom.value] || '0')
      return total + val
    }, 0)
    return (Math.round(drawer * 100) - floatTakenOffPence) / 100
  }, [cashValues, existingSession, isTillSent, floatTakenOffPence])

  const cardNum = parseFloat(cardTotal) || 0
  const stripeNum = parseFloat(stripeTotal) || 0
  const onlineNum = parseFloat(onlineTotal) || 0
  const drinksSalesNum = parseFloat(drinksSales) || 0
  const foodSalesNum = parseFloat(foodSales) || 0
  const otherSalesNum = parseFloat(otherSales) || 0
  const cashExpectedNum = parseFloat(cashExpected) || 0
  const cashVariance = cashCountedTotal - cashExpectedNum
  // Flag ANY non-zero variance (rounded to pence) so it surfaces inline for review.
  const varianceFlagged = Number(cashVariance.toFixed(2)) !== 0
  const varianceClass = cashVarianceTextClass(cashVariance)
  const totalRevenue = cashCountedTotal + cardNum + stripeNum + onlineNum
  const salesSplitTotal = drinksSalesNum + foodSalesNum + otherSalesNum
  const salesSplitVariance = Number((salesSplitTotal - totalRevenue).toFixed(2))
  // Till sales against takings (BK-119): a gap over £5 needs a note before submitting (D33).
  const salesGap = salesSplitTotal > 0 ? salesSplitVariance : null
  const gapNeedsNote = needsSalesGapNote(salesGap)
  const gapNoteMissing = gapNeedsNote && !notes.trim()
  // Stripe is historic (the last Stripe takings were 1 January 2026), so its field shows only
  // on a cash-up that already holds a Stripe amount, which saving must keep.
  const showStripe = getBreakdownValue(existingSession, 'STRIPE', 'countedAmount') !== 0
  // Online is what customers paid by card on their own phone (till bill payments, A18). The till sends
  // it as its own line, apart from the card reader's total, so it shows only on a cash-up that holds
  // one, and saving must keep it (a taken-over day would otherwise lose the row).
  const showOnline = getBreakdownValue(existingSession, 'ONLINE', 'countedAmount') !== 0
  const paymentNames = ['Cash', 'Card', ...(showStripe ? ['Stripe'] : []), ...(showOnline ? ['Online'] : [])]
  const cashCardTitle = `${paymentNames.slice(0, -1).join(', ')} & ${paymentNames[paymentNames.length - 1]}`
  const target = parseFloat(targetAmount) || 0

  const buildSessionDTO = useCallback((status: UpsertCashupSessionDTO['status'] = 'draft'): UpsertCashupSessionDTO => {
    const cashCounts = DENOMINATIONS.map(denom => {
      const val = parseFloat(cashValues[denom.value] || '0')
      return { denomination: denom.value, totalAmount: val }
    }).filter(c => c.totalAmount > 0)

    return {
      siteId,
      sessionDate,
      status,
      notes: [notes, autoNotes].filter(Boolean).join('\n\n').trim() || null,
      // The member of staff's own words, checked at submit against a sales and takings gap.
      gapNote: notes.trim() || null,
      paymentBreakdowns: [
        { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: cashExpectedNum, countedAmount: cashCountedTotal },
        { paymentTypeCode: 'CARD', paymentTypeLabel: 'Card', expectedAmount: cardNum, countedAmount: cardNum },
        { paymentTypeCode: 'STRIPE', paymentTypeLabel: 'Stripe', expectedAmount: stripeNum, countedAmount: stripeNum },
        ...(showOnline
          ? [{ paymentTypeCode: 'ONLINE', paymentTypeLabel: 'Online (paid on a phone)', expectedAmount: onlineNum, countedAmount: onlineNum }]
          : []),
      ],
      salesBreakdowns: [
        { salesCategory: 'drinks_sales', amount: drinksSalesNum },
        { salesCategory: 'food_sales', amount: foodSalesNum },
        { salesCategory: 'other_sales', amount: otherSalesNum },
      ],
      cashCounts,
      // A day taken over: the server works the cash figure out from this choice, not from countedAmount.
      ...(takenOver ? { cashCountIncludesFloat: countIncludesFloat } : {}),
    }
  }, [autoNotes, cardNum, cashCountedTotal, cashExpectedNum, cashValues, countIncludesFloat, drinksSalesNum, foodSalesNum, notes, onlineNum, otherSalesNum, sessionDate, showOnline, siteId, stripeNum, takenOver])

  // The missing-days list beside the form. A failed refresh keeps the list already shown.
  const refreshMissingDates = useCallback(() => {
    getMissingCashupDatesAction(siteId)
      .then(r => {
        if (r.success && r.dates) setMissingDates(r.dates)
      })
      .catch(() => {
        // Nothing to show: the list is rebuilt on the next page load.
      })
  }, [siteId])

  const handleSave = useCallback(async () => {
    setSaving(true)
    try {
      const res = await upsertSessionAction(buildSessionDTO('draft'), sessionId ?? undefined)
      if (res.success) {
        if (res.data?.id) setSessionId(res.data.id)
        setCurrentStatus(res.data?.status ?? 'draft')
        setEditMode(true)
        setLastSaved(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }))
        toast.success('Session saved')
        refreshMissingDates()
        router.refresh()
      } else {
        toast.error(res.error || 'Failed to save')
      }
    } catch {
      toast.error('Failed to save session')
    } finally {
      setSaving(false)
    }
  }, [buildSessionDTO, refreshMissingDates, router, sessionId])

  const handleSubmit = useCallback(async () => {
    if (gapNoteMissing && salesGap !== null) {
      toast.error(salesGapNoteMessage(salesGap))
      document.getElementById('input-notes')?.focus()
      return
    }
    const shouldStayOnCurrentDate = Boolean(sessionId && editMode && currentStatus && currentStatus !== 'draft')
    setSaving(true)
    try {
      const res = await upsertAndSubmitSessionAction(buildSessionDTO('draft'), sessionId ?? undefined)
      if (res.success) {
        toast.success('Session submitted for approval')
        setCurrentStatus(res.data?.status ?? 'submitted')
        setEditMode(false)
        if (res.data?.id) setSessionId(res.data.id)
        if (shouldStayOnCurrentDate) {
          // Only refreshed when staying: started just before leaving, Next.js would post the call
          // to the next page, which cannot answer it (Sentry JAVASCRIPT-NEXTJS-3, 13 December 2026).
          refreshMissingDates()
          router.replace(`/cashing-up/daily?date=${sessionDate}&siteId=${siteId}`)
          router.refresh()
        } else {
          const nextDate = missingDates.find(d => d !== sessionDate)
          clearFormFields()
          if (nextDate) {
            router.push(`/cashing-up/daily?date=${nextDate}&siteId=${siteId}`)
          } else {
            router.push('/cashing-up/dashboard')
          }
        }
      } else {
        toast.error(res.error || 'Failed to submit')
      }
    } catch {
      toast.error('Failed to submit session')
    } finally {
      setSaving(false)
    }
  }, [buildSessionDTO, clearFormFields, currentStatus, editMode, gapNoteMissing, missingDates, refreshMissingDates, router, salesGap, sessionDate, sessionId, siteId])

  const handleOpenForEditing = useCallback(() => {
    if (isLockedStatus) {
      toast.error('Locked sessions cannot be edited')
      return
    }
    if (isVoided) {
      toast.error('Voided sessions cannot be edited')
      return
    }
    setEditMode(true)
  }, [isLockedStatus, isVoided])

  const handleStatusAction = useCallback(async (
    action: 'approve' | 'lock' | 'unlock'
  ) => {
    if (!sessionId) {
      toast.error('Save the session first')
      return
    }

    setSaving(true)
    try {
      const result =
        action === 'approve'
          ? await approveSessionAction(sessionId)
          : action === 'lock'
            ? await lockSessionAction(sessionId)
            : await unlockSessionAction(sessionId)

      if (result.success) {
        setCurrentStatus(result.data?.status ?? (action === 'unlock' ? 'approved' : action === 'lock' ? 'locked' : 'approved'))
        setEditMode(false)
        toast.success(
          action === 'approve'
            ? 'Session approved'
            : action === 'lock'
              ? 'Session locked'
              : 'Session unlocked'
        )
        router.refresh()
      } else {
        toast.error(result.error || `Failed to ${action} session`)
      }
    } catch {
      toast.error(`Failed to ${action} session`)
    } finally {
      setSaving(false)
    }
  }, [router, sessionId])

  const handleSaveTarget = useCallback(async () => {
    const amount = parseFloat(targetAmount)
    if (!Number.isFinite(amount) || amount < 0) {
      toast.error('Target must be a positive amount')
      return
    }

    setSavingTarget(true)
    try {
      const result = await setDailyTargetAction(siteId, sessionDate, amount)
      if (result.success) {
        toast.success('Daily target saved')
        router.refresh()
      } else {
        toast.error(result.error || 'Failed to save target')
      }
    } catch {
      toast.error('Failed to save target')
    } finally {
      setSavingTarget(false)
    }
  }, [router, sessionDate, siteId, targetAmount])

  const handleVoidSession = useCallback(async () => {
    if (!sessionId) return

    const reason = voidReasonInput.trim()
    if (!reason) {
      toast.error('Please give a reason for voiding this session')
      return
    }

    setVoiding(true)
    try {
      const result = await voidCashupSession({ sessionId, reason })
      if (result.success) {
        toast.success('Session voided')
        setShowVoidConfirm(false)
        setVoidReasonInput('')
        setVoidedAt(new Date().toISOString())
        setVoidReason(reason)
        setEditMode(false)
        router.refresh()
      } else {
        toast.error(result.error || 'Failed to void session')
      }
    } catch {
      toast.error('Failed to void session')
    } finally {
      setVoiding(false)
    }
  }, [router, sessionId, voidReasonInput])

  const handleTakeOver = useCallback(async () => {
    if (!sessionId) return

    const reason = takeOverReasonInput.trim()
    if (!reason) {
      setTakeOverError('Give a reason for taking this day over by hand.')
      return
    }

    setTakingOver(true)
    setTakeOverError(null)
    try {
      const result = await takeOverTillCashup({ sessionId, reason })
      if (result.success) {
        toast.success('Day taken over by hand')
        setShowTakeOverConfirm(false)
        setTakeOverReasonInput('')
        router.refresh()
      } else {
        // The dialog stays open with the reason typed.
        setTakeOverError(result.error || 'Failed to take this day over')
      }
    } catch {
      setTakeOverError('Failed to take this day over')
    } finally {
      setTakingOver(false)
    }
  }, [router, sessionId, takeOverReasonInput])

  const closeTakeOverDialog = useCallback(() => {
    if (takingOver) return
    setShowTakeOverConfirm(false)
    setTakeOverReasonInput('')
    setTakeOverError(null)
  }, [takingOver])

  const handleDeleteSession = useCallback(async () => {
    if (!sessionId) return

    setSaving(true)
    try {
      const result = await deleteSessionAction(sessionId)
      if (result.success) {
        toast.success('Session deleted')
        setShowDeleteConfirm(false)
        clearFormFields()
        router.refresh()
      } else {
        toast.error(result.error || 'Failed to delete session')
      }
    } catch {
      toast.error('Failed to delete session')
    } finally {
      setSaving(false)
    }
  }, [clearFormFields, router, sessionId])

  const cashupDateUrl = useCallback((date: string, openForEditing = false): string => {
    const params = new URLSearchParams({ date, siteId })
    if (openForEditing) params.set('edit', '1')
    return `/cashing-up/daily?${params.toString()}`
  }, [siteId])

  const onDateChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newDate = e.target.value
    if (newDate) {
      router.push(`/cashing-up/daily?date=${newDate}&siteId=${siteId}`)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent, nextId: string) => {
    if (e.key === 'ArrowRight' || e.key === 'Tab') {
      const nextElement = document.getElementById(nextId)
      if (nextElement && e.key === 'ArrowRight') {
        e.preventDefault()
        nextElement.focus()
        if (nextElement instanceof HTMLInputElement) nextElement.select()
      }
    }
  }

  // Header actions: the secondary Lock or Unlock first, the destructive Delete and Void next,
  // and Approve, the primary next step, last.
  const statusActions = (
    <>
      {!isVoided && currentStatus === 'approved' && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => handleStatusAction('lock')}
          loading={saving}
        >
          Lock
        </Button>
      )}
      {!isVoided && currentStatus === 'locked' && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => handleStatusAction('unlock')}
          loading={saving}
        >
          Unlock
        </Button>
      )}
      {sessionId && currentStatus !== 'locked' && !isTillSent && !takenOver && (
        <Button
          variant="danger"
          size="sm"
          onClick={() => setShowDeleteConfirm(true)}
          loading={saving}
        >
          Delete
        </Button>
      )}
      {sessionId && isTillSent && currentStatus !== 'locked' && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setShowTakeOverConfirm(true)}
        >
          Take over by hand
        </Button>
      )}
      {sessionId && !isVoided && (
        <Button
          variant="danger"
          size="sm"
          onClick={() => setShowVoidConfirm(true)}
          loading={voiding}
        >
          Void
        </Button>
      )}
      {!isVoided && currentStatus === 'submitted' && (
        <Button
          variant="primary"
          size="sm"
          onClick={() => handleStatusAction('approve')}
          loading={saving}
        >
          Approve
        </Button>
      )}
    </>
  )

  return (
    <PageLayout {...cashingUpLayout(CASHING_UP_DAILY_SUBTITLE)} headerActions={statusActions}>
      {/* Date and target */}
      <Card>
        <CardBody>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Date" className="flex-shrink-0">
              <Input
                type="date"
                value={sessionDate}
                onChange={onDateChange}
                className="font-medium"
              />
            </Field>
            <Badge tone="neutral" className="mb-2">
              {format(parseISO(sessionDate), 'EEEE')}
            </Badge>
            {currentStatus && (
              <Badge tone={cashupSessionStatusTone(currentStatus)} dot className="mb-2">
                {currentStatus}
              </Badge>
            )}
            {isVoided && (
              <Badge tone="neutral" dot className="mb-2">
                Voided
              </Badge>
            )}
            <div className="ml-auto flex items-end gap-1.5 text-xs">
              <Field label="Target">
                <Input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.01"
                  value={targetAmount}
                  onChange={(event) => setTargetAmount(event.target.value)}
                  className={`${numberInputNoSpinnerClass} w-24 text-right font-mono`}
                />
              </Field>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleSaveTarget}
                loading={savingTarget}
              >
                Save Target
              </Button>
              {target > 0 && (
                <div className="pb-1 font-semibold font-mono text-text-muted">
                  £{fmt(target)}
                </div>
              )}
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Voided session notice */}
      {isVoided && (
        <Alert tone="warning">
          This cash-up session has been voided. It is kept for audit but excluded from totals.
          {voidReason ? ` Reason: ${voidReason}` : ''}
        </Alert>
      )}

      {/* A day the till sent: read-only here. A voided one still shows this as well as the notice above. */}
      {isTillSent && existingSession && (
        <Alert tone="info" title="Sent by the till">
          <p>
            Till reference {existingSession.till_reference ?? 'unknown'}, close {existingSession.till_close_no ?? 'unknown'}.
            {' '}Float £{fmt(existingSession.till_float_amount ?? 0)}, not takings.
          </p>
          {(existingSession.till_service_charge_amount ?? 0) > 0 && (
            <p>Service charge £{fmt(existingSession.till_service_charge_amount ?? 0)}, kept apart from sales.</p>
          )}
          <p>To correct this day, take it over by hand.</p>
        </Alert>
      )}

      {/* A day a manager took over by hand: an ordinary hand-entered day, with what the till sent kept. */}
      {takenOver && existingSession && (
        <Alert tone="info" title="Taken over from the till">
          <p>
            Taken over by hand on{' '}
            {formatDateTimeInLondon(existingSession.till_taken_over_at as string, { dateStyle: 'medium', timeStyle: 'short' })}
            {' '}because: {existingSession.till_takeover_reason}.
          </p>
          <p>
            The till sent: cash counted £{fmt(tillSnapshotCounted(existingSession, 'CASH'))}, card counted £
            {fmt(tillSnapshotCounted(existingSession, 'CARD'))}, till reference {existingSession.till_reference ?? 'unknown'},
            {' '}close {existingSession.till_close_no ?? 'unknown'}.
          </p>
        </Alert>
      )}

      {/* Missing dates alert */}
      {missingDates.length > 0 && (
        <Alert
          tone="warning"
          icon={<Icon name="alertTriangle" size={16} />}
          title={`${missingDates.length} missing cashing up ${missingDates.length === 1 ? 'entry' : 'entries'}`}
        >
          <div className="flex flex-wrap gap-1.5">
            {missingDates.slice(0, 10).map(d => (
              <Button
                key={d}
                size="xs"
                variant={d === sessionDate ? 'primary' : 'secondary'}
                aria-current={d === sessionDate ? 'date' : undefined}
                onClick={() => router.push(`/cashing-up/daily?date=${d}&siteId=${siteId}`)}
              >
                {format(parseISO(d), 'EEE dd MMM')}
              </Button>
            ))}
            {missingDates.length > 10 && (
              <span className="text-xs text-text-muted self-center">
                +{missingDates.length - 10} more
              </span>
            )}
          </div>
        </Alert>
      )}

      <div className={isVoided ? 'grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-6 opacity-60' : 'grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-6'}>
        {/* Column 1: Cash and payment totals */}
        <Card>
          <CardHeader
            title={cashCardTitle}
            subtitle={lastSaved ? `Saved at ${lastSaved}` : 'Cash drawer and payment totals'}
          />
          <CardBody className="space-y-4">
            <Fieldset legend="Cash drawer count (total value)">
              <div className="grid grid-cols-2 gap-1">
                {DENOMINATIONS.map((denom, index) => {
                  const nextDenom = DENOMINATIONS[index + 1]
                  const nextId = nextDenom ? `input-denom-${nextDenom.value}` : 'input-cash-expected'
                  return (
                    <div
                      key={denom.value}
                      className="flex items-center justify-between bg-surface-2 px-1.5 py-0.5 rounded-default border border-border"
                    >
                      <span className="text-xs sm:text-meta font-medium text-text-muted w-7 text-center">
                        {denom.label}
                      </span>
                      <div className="flex items-center gap-0.5">
                        <span className="text-text-soft text-xs" aria-hidden="true">£</span>
                        <Input
                          id={`input-denom-${denom.value}`}
                          aria-label={`${denom.label} total`}
                          type="number"
                          inputMode="decimal"
                          step="0.01"
                          placeholder="0.00"
                          value={cashValues[denom.value] || ''}
                          onChange={(e) => handleCashValueChange(denom.value, e.target.value)}
                          onKeyDown={(e) => handleKeyDown(e, nextId)}
                          onWheel={(e) => e.currentTarget.blur()}
                          className={`${numberInputNoSpinnerClass} h-6 min-h-touch sm:min-h-0 w-16 sm:w-14 px-1 sm:p-0 text-right text-xs bg-transparent border-none font-mono`}
                          disabled={fieldsDisabled}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            </Fieldset>

            {/* Cash totals */}
            <div className="pt-2 border-t border-border space-y-1.5">
              {takenOver && tillFloat > 0 && (
                <div className="space-y-1">
                  <Checkbox
                    label={`My count includes the till float of £${fmt(tillFloat)}`}
                    checked={countIncludesFloat}
                    onChange={setCountIncludesFloat}
                    disabled={fieldsDisabled}
                  />
                  <p className="text-xs text-text-muted">
                    {countIncludesFloat
                      ? `Your count includes the till float of £${fmt(tillFloat)}. The float is taken off to give the cash figure.`
                      : 'Your count is cash only. Nothing is taken off.'}
                  </p>
                </div>
              )}
              <div className="flex justify-between items-center">
                <span className="text-xs font-semibold text-text-strong">Total counted:</span>
                <span className="font-mono font-bold text-base">£{fmt(cashCountedTotal)}</span>
              </div>

              <div className="flex justify-between items-center pt-1.5 border-t border-border">
                <span className="text-xs text-text-muted font-medium">Expected (cashing up):</span>
                <div className="flex items-center gap-1">
                  <span className="text-text-soft text-xs" aria-hidden="true">£</span>
                  <Input
                    id="input-cash-expected"
                    aria-label="Expected cash (cashing up)"
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    value={cashExpected}
                    onChange={(e) => setCashExpected(e.target.value)}
                    onKeyDown={(e) => handleKeyDown(e, 'input-card-total')}
                    onWheel={(e) => e.currentTarget.blur()}
                    className={`${numberInputNoSpinnerClass} h-7 min-h-touch sm:min-h-0 w-24 px-1 sm:p-0 text-right text-xs font-mono`}
                    disabled={fieldsDisabled}
                  />
                </div>
              </div>

              <div className="flex justify-between items-center">
                <span className="text-xs font-medium text-text">Variance:</span>
                <span className={`font-mono font-bold ${varianceClass}`}>
                  £{fmt(cashVariance)}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-2">
              <Field label="Card total (terminal)">
                <Input
                  id="input-card-total"
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  value={cardTotal}
                  onChange={(e) => setCardTotal(e.target.value)}
                  onKeyDown={(e) => handleKeyDown(e, showStripe ? 'input-stripe-total' : showOnline ? 'input-online-total' : 'input-drinks-sales')}
                  placeholder="0.00"
                  icon={<Icon name="pound" size={16} />}
                  className={compactAmountInputClass}
                  disabled={fieldsDisabled}
                />
              </Field>

              {showStripe && (
                <Field label="Stripe total (historic)">
                  <Input
                    id="input-stripe-total"
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    value={stripeTotal}
                    onChange={(e) => setStripeTotal(e.target.value)}
                    onKeyDown={(e) => handleKeyDown(e, showOnline ? 'input-online-total' : 'input-drinks-sales')}
                    placeholder="0.00"
                    icon={<Icon name="pound" size={16} />}
                    className={compactAmountInputClass}
                    disabled={fieldsDisabled}
                  />
                </Field>
              )}

              {showOnline && (
                <Field label="Online total (paid on a phone, not in the card total)">
                  <Input
                    id="input-online-total"
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    value={onlineTotal}
                    onChange={(e) => setOnlineTotal(e.target.value)}
                    onKeyDown={(e) => handleKeyDown(e, 'input-drinks-sales')}
                    placeholder="0.00"
                    icon={<Icon name="pound" size={16} />}
                    className={compactAmountInputClass}
                    disabled={fieldsDisabled}
                  />
                </Field>
              )}
            </div>

          </CardBody>
        </Card>

        {/* Column 2: Sales split, notes and actions */}
        <Card>
          <CardHeader title="Sales Split" subtitle="Used for P&L health checks" />
          <CardBody className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-3">
              <Field label="Drinks sales">
                <Input
                  id="input-drinks-sales"
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  value={drinksSales}
                  onChange={(e) => setDrinksSales(e.target.value)}
                  onKeyDown={(e) => handleKeyDown(e, 'input-food-sales')}
                  placeholder="0.00"
                  icon={<Icon name="pound" size={16} />}
                  className={compactAmountInputClass}
                  disabled={fieldsDisabled}
                />
              </Field>

              <Field label="Food sales">
                <Input
                  id="input-food-sales"
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  value={foodSales}
                  onChange={(e) => setFoodSales(e.target.value)}
                  onKeyDown={(e) => handleKeyDown(e, 'input-other-sales')}
                  placeholder="0.00"
                  icon={<Icon name="pound" size={16} />}
                  className={compactAmountInputClass}
                  disabled={fieldsDisabled}
                />
              </Field>

              <Field label="Other sales">
                <Input
                  id="input-other-sales"
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  value={otherSales}
                  onChange={(e) => setOtherSales(e.target.value)}
                  placeholder="0.00"
                  icon={<Icon name="pound" size={16} />}
                  className={compactAmountInputClass}
                  disabled={fieldsDisabled}
                />
              </Field>
            </div>

            {/* Variance summary: any non-zero variance is flagged for review */}
            <Alert tone={cashVarianceAlertTone(cashVariance)}>
              <div className="flex justify-between items-center">
                <span>{varianceFlagged ? 'Cash variance: review before approving' : 'Cash balanced'}</span>
                <strong className={varianceClass}>
                  £{fmt(cashVariance)}
                </strong>
              </div>
            </Alert>

            {/* Notes: required when till sales and takings differ by more than £5 (D33) */}
            <Field
              label="Notes / variance reason"
              required={gapNeedsNote}
              hint={gapNeedsNote && !gapNoteMissing ? 'Explains the gap between till sales and takings.' : undefined}
              error={gapNoteMissing && salesGap !== null && !fieldsDisabled ? salesGapNoteMessage(salesGap) : undefined}
            >
              <Input
                id="input-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Enter your notes here..."
                className="h-8 min-h-touch sm:min-h-0 py-1 text-xs"
                disabled={fieldsDisabled}
              />
            </Field>

            {autoNotes && (
              <Alert tone="warning" role="status" size="sm" title="Auto-detected events:">
                <span className="whitespace-pre-wrap">{autoNotes}</span>
              </Alert>
            )}

            {/* The form's own actions: a voided session has none */}
            {!isVoided && !isTillSent && (
              <FormFooter>
                {isReadOnlyStatus && !editMode ? (
                  <Button
                    variant="secondary"
                    onClick={handleOpenForEditing}
                    disabled={isLockedStatus}
                    icon={<Icon name="edit" size={14} />}
                  >
                    Edit Takings
                  </Button>
                ) : (
                  <>
                    <Button variant="secondary" onClick={handleSave} loading={saving} disabled={fieldsDisabled}>
                      Save Draft
                    </Button>
                    <Button variant="primary" onClick={handleSubmit} loading={saving} disabled={fieldsDisabled}>
                      Submit
                    </Button>
                  </>
                )}
              </FormFooter>
            )}
          </CardBody>
        </Card>

        {/* Column 3: Week at a glance */}
        <Card>
          <CardHeader title="Week at a Glance" />
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Day</TableHead>
                <TableHead align="right">Cash</TableHead>
                <TableHead align="right">Card</TableHead>
                <TableHead align="right">Total</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {weeklyError ? (
                // A failed read is shown as a failure, never as a week with no takings.
                <TableRow>
                  <TableCell colSpan={4} className="whitespace-normal">
                    <Alert tone="danger" size="sm" title="Couldn't load this week">{weeklyError}</Alert>
                  </TableCell>
                </TableRow>
              ) : weeklyData.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4}>
                    <Empty size="sm" title="No takings for this week" description="No cash-ups were recorded this week." />
                  </TableCell>
                </TableRow>
              ) : (
                weeklyData.map((row) => (
                  <TableRow key={row.session_date}>
                    <TableCell className="font-medium">
                      <div className="flex items-center gap-2">
                        <span>{dayName(row.session_date)}</span>
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => router.push(cashupDateUrl(row.session_date, row.status !== 'locked'))}
                          disabled={row.status === 'locked'}
                          icon={<Icon name="edit" size={12} />}
                          aria-label={`Edit takings for ${format(parseISO(row.session_date), 'EEEE dd MMM')}`}
                          title="Edit takings"
                        />
                      </div>
                    </TableCell>
                    <TableCell align="right" className="font-mono text-xs">
                      £{fmt(row.cash_counted_amount ?? 0)}
                    </TableCell>
                    <TableCell align="right" className="font-mono text-xs">
                      £{fmt(row.non_cash_counted_amount ?? 0)}
                    </TableCell>
                    <TableCell align="right" className="font-mono text-xs">
                      £{fmt(row.total_counted_amount ?? 0)}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </Card>
      </div>

      {/* Revenue stats */}
      <StatGrid columns={(4 + (showStripe ? 1 : 0) + (showOnline ? 1 : 0)) as 4 | 5 | 6}>
        <Stat label="Cash counted" value={`£${fmt(cashCountedTotal)}`} />
        <Stat label="Card" value={`£${fmt(cardNum)}`} />
        {showStripe && <Stat label="Stripe" value={`£${fmt(stripeNum)}`} />}
        {showOnline && <Stat label="Online (phone)" value={`£${fmt(onlineNum)}`} />}
        <Stat
          label="Total revenue"
          value={`£${fmt(totalRevenue)}`}
          delta={target > 0 ? Math.round((totalRevenue / target) * 100) - 100 : undefined}
          hint={target > 0 ? `Target: £${fmt(target)}` : undefined}
        />
        <Stat
          label="Split difference"
          value={`£${fmt(salesSplitVariance)}`}
          hint={gapNeedsNote ? 'Over £5: say why in the notes' : 'Till sales less takings'}
          tone={gapNoteMissing ? 'warning' : 'default'}
        />
      </StatGrid>
      {/* What was paid outside the till for this day, to help explain the split difference (BK-119). */}
      <CashupDayMoneyCard sessionDate={sessionDate} />
      <ConfirmDialog
        open={showDeleteConfirm}
        title="Delete Cash-Up Session"
        message="Delete this cash-up session and its payment, cash count, and sales rows?"
        confirmLabel="Delete"
        tone="danger"
        onConfirm={handleDeleteSession}
        onClose={() => setShowDeleteConfirm(false)}
      />
      {/* Take over by hand: the void dialog's pattern, with a required reason */}
      <Modal
        open={showTakeOverConfirm}
        onClose={closeTakeOverDialog}
        title="Take over this day by hand"
        description="The till's figures are kept for the record. The day becomes a draft you can edit here, then submit and approve as usual. If the till sends this day again, it will be refused and the duty manager alerted."
        width="sm"
        footer={
          <>
            <Button variant="secondary" onClick={closeTakeOverDialog} disabled={takingOver}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={takingOver}
              disabled={!takeOverReasonInput.trim()}
              onClick={handleTakeOver}
            >
              Take over
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {isVoided && (
            <Alert tone="warning">
              This day is voided. Taking it over un-voids it, so it counts in the totals again, with the till&apos;s figures until you change them.
            </Alert>
          )}
          <Field label="Reason" required>
            <Textarea
              value={takeOverReasonInput}
              onChange={(e) => setTakeOverReasonInput(e.target.value)}
              rows={3}
              placeholder="Why is this day being taken over by hand?"
              disabled={takingOver}
            />
          </Field>
          {takeOverError && <Alert tone="danger">{takeOverError}</Alert>}
        </div>
      </Modal>
      {/* Void dialog: ConfirmDialog pattern with a required reason field */}
      <Modal
        open={showVoidConfirm}
        onClose={() => {
          if (!voiding) {
            setShowVoidConfirm(false)
            setVoidReasonInput('')
          }
        }}
        title="Void Cash-Up Session"
        description="The session stays on record for audit but is excluded from totals and reports."
        width="sm"
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setShowVoidConfirm(false)
                setVoidReasonInput('')
              }}
              disabled={voiding}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={voiding}
              disabled={!voidReasonInput.trim()}
              onClick={handleVoidSession}
            >
              Void
            </Button>
          </>
        }
      >
        <Field label="Reason" required>
          <Textarea
            value={voidReasonInput}
            onChange={(e) => setVoidReasonInput(e.target.value)}
            rows={3}
            placeholder="Why is this session being voided?"
            disabled={voiding}
          />
        </Field>
      </Modal>
    </PageLayout>
  )
}
