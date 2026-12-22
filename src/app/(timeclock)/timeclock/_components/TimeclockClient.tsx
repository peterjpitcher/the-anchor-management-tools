'use client'

import { useState, useTransition, useEffect, useMemo, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { clockIn, clockOut } from '@/app/actions/timeclock'
import { Alert, Avatar, Button, Input, Modal, Section, Stat, StatGrid, toast } from '@/ds'
import { KioskShell } from '@/components/shells/KioskShell'
import { disambiguatedNames } from '@/lib/employees/display-name'
import { cn } from '@/lib/utils'
import { KIOSK_DOT_CLASSES, KIOSK_TILE_CLASSES } from './status-ui'
import { formatDateInLondon, formatDateTimeInLondon } from '@/lib/dateUtils'
import { ALREADY_CLOCKED_IN_MESSAGE, NO_OPEN_SESSION_MESSAGE } from '@/lib/timeclock/messages'

/** How often an idle kiosk fetches who is clocked in, so it never acts on a stale list. */
const KIOSK_REFRESH_MS = 60_000

interface Employee {
  employee_id: string
  first_name: string | null
  last_name: string | null
  preferred_name: string | null
}

// /timeclock is a public route, so every prop on this component is serialised
// into the RSC payload that any anonymous visitor receives. A full
// TimeclockSession carries manager_note, rate_override, premium_reason and the
// rest of the review/pay columns, so the kiosk takes only the three fields it
// actually renders. Widen this type only with something safe to publish.
export interface KioskSession {
  employee_id: string
  clock_in_at: string
  employee_name: string
}

interface TimeclockClientProps {
  employees: Employee[]
  openSessions: KioskSession[]
  /** The staff list did not load: the kiosk says so instead of showing an empty grid. */
  employeesLoadFailed?: boolean
  /**
   * Who is clocked in did not load: the kiosk says so instead of showing everyone as not
   * clocked in, and the PIN dialog asks whether to clock in or out.
   */
  sessionsLoadFailed?: boolean
}

type ClockDirection = 'in' | 'out'

// The kiosk is a shared screen, so staff need to spot themselves at a glance:
// the preferred name is what they answer to. 'Staff' stays as the last-resort
// fallback so a card is never blank.
//
// Names are resolved across the whole list rather than per card, so two people
// who would otherwise read identically (two Jacobs with no preferred name set)
// each gain a surname. Tapping the wrong card on a shared kiosk clocks the
// wrong person in, so an ambiguous card is not acceptable here.
function buildNameMap(employees: Employee[]): Map<string, string> {
  return new Map(
    disambiguatedNames(employees, 'Staff').map(({ employee, name }) => [employee.employee_id, name]),
  )
}

function formatTime(iso: string): string {
  return formatDateTimeInLondon(iso, { hour: '2-digit', minute: '2-digit' })
}

export default function TimeclockClient({
  employees,
  openSessions: initialSessions,
  employeesLoadFailed = false,
  sessionsLoadFailed = false,
}: TimeclockClientProps) {
  const router = useRouter()
  const [sessions, setSessions] = useState(initialSessions)
  // A refresh (Try Again, or the one after each clock in or out) brings the server's list of who
  // is clocked in. Take it, so a load that failed and then worked never leaves the kiosk showing
  // the empty list from the failed load as "everyone not clocked in".
  const [sessionsFromServer, setSessionsFromServer] = useState(initialSessions)
  if (initialSessions !== sessionsFromServer) {
    setSessionsFromServer(initialSessions)
    setSessions(initialSessions)
  }
  const [isPending, startTransition] = useTransition()
  const [currentTime, setCurrentTime] = useState('')
  const [currentDate, setCurrentDate] = useState('')
  // The dialog keeps showing its person while it animates closed, so `pinOpen` shuts it and
  // `pinTarget` is only replaced when the next tile is tapped.
  const [pinTarget, setPinTarget] = useState<Employee | null>(null)
  const [pinOpen, setPinOpen] = useState(false)
  const [pin, setPin] = useState('')

  const nameById = useMemo(() => buildNameMap(employees), [employees])
  const empName = useCallback(
    (e: Employee) => nameById.get(e.employee_id) ?? 'Staff',
    [nameById],
  )

  // Live clock
  useEffect(() => {
    function updateClock() {
      const now = new Date()
      setCurrentTime(formatDateTimeInLondon(now, { hour: '2-digit', minute: '2-digit', second: '2-digit' }))
      setCurrentDate(formatDateInLondon(now, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))
    }
    updateClock()
    const interval = setInterval(updateClock, 1000)
    return () => clearInterval(interval)
  }, [])

  // The kiosk stays open all day on a shared iPad. People also clock in on the till and the FOH
  // screens, and the nightly job closes forgotten sessions, so it fetches who is clocked in every
  // minute and whenever the screen is woken, instead of trusting the list from when it loaded.
  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') router.refresh()
    }
    const interval = setInterval(refreshIfVisible, KIOSK_REFRESH_MS)
    document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [router])

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  const clockedInIds = new Set(sessions.map(s => s.employee_id))
  const activeCount = employees.length
  const clockedInCount = sessions.length

  const handleClock = (emp: Employee) => {
    if (!UUID_RE.test(emp.employee_id)) {
      toast.error('Invalid employee selection')
      return
    }

    setPinTarget(emp)
    setPinOpen(true)
    setPin('')
  }

  const closePin = () => {
    if (isPending) return
    setPinOpen(false)
    setPin('')
  }

  // With who is clocked in unknown, the person says which way they are going.
  const submitPin = (direction?: ClockDirection) => {
    if (!pinTarget) return

    const normalizedPin = pin.replace(/\D/g, '')
    if (normalizedPin.length !== 4) {
      toast.error('Enter your 4-digit PIN')
      return
    }

    const resolvedDirection: ClockDirection | undefined = sessionsLoadFailed
      ? direction
      : clockedInIds.has(pinTarget.employee_id) ? 'out' : 'in'
    if (!resolvedDirection) {
      toast.error('Choose Clock In or Clock Out')
      return
    }

    startTransition(async () => {
      try {
        if (resolvedDirection === 'out') {
          const result = await clockOut(pinTarget.employee_id, normalizedPin)
          if (!result.success && result.error === NO_OPEN_SESSION_MESSAGE) {
            // The screen was out of date: they were clocked out elsewhere (the till, a manager or
            // the nightly job). Show the right state and the right next step.
            setSessions(prev => prev.filter(s => s.employee_id !== pinTarget.employee_id))
            setPinOpen(false)
            setPin('')
            router.refresh()
            toast.error("You're not clocked in. The screen is updated: tap your name to clock in.")
            return
          }
          if (!result.success) { toast.error(result.error); return }
          toast.success(`See you later, ${empName(pinTarget)}!`)
          setSessions(prev => prev.filter(s => s.employee_id !== pinTarget.employee_id))
        } else {
          const result = await clockIn(pinTarget.employee_id, normalizedPin)
          if (!result.success && result.error === ALREADY_CLOCKED_IN_MESSAGE) {
            // The screen was out of date: they clocked in elsewhere. Fetch the real list, which
            // carries their clock-in time, so their tile offers Clock Out.
            setPinOpen(false)
            setPin('')
            router.refresh()
            toast.error("You're already clocked in. The screen is updated: tap your name to clock out.")
            return
          }
          if (!result.success) { toast.error(result.error); return }
          toast.success(`Welcome in, ${empName(pinTarget)}!`)
          // Narrowed rather than spread: clockIn returns the whole row, and the
          // kiosk must not hold pay or review columns in client state.
          setSessions(prev => [...prev, {
            employee_id: result.data.employee_id,
            clock_in_at: result.data.clock_in_at,
            employee_name: empName(pinTarget),
          }])
        }
        setPinOpen(false)
        setPin('')
        router.refresh()
      } catch {
        toast.error('Something went wrong. Please try again.')
      }
    })
  }

  const pinTargetClockedIn = pinTarget ? clockedInIds.has(pinTarget.employee_id) : false
  const pinDescription = sessionsLoadFailed
    ? 'Enter your PIN, then choose Clock In or Clock Out'
    : pinTargetClockedIn ? 'Enter your PIN to clock out' : 'Enter your PIN to clock in'
  const retryButton = (
    <div className="mt-3">
      <Button type="button" variant="secondary" size="sm" onClick={() => router.refresh()}>
        Try Again
      </Button>
    </div>
  )

  return (
    <KioskShell
      title="Staff Timeclock"
      aside={
        <div>
          <p className="font-mono text-4xl font-bold leading-none tracking-tight shell:text-6xl">{currentTime}</p>
          <p className="mt-2 text-sm text-on-dark-muted">{currentDate}</p>
        </div>
      }
      footer="The Anchor, Staines-upon-Thames"
    >
      {employeesLoadFailed && (
        <Alert tone="danger" title="Could Not Load Staff">
          The staff list did not load, so nobody can clock in or out here yet.
          {retryButton}
        </Alert>
      )}
      {sessionsLoadFailed && !employeesLoadFailed && (
        <Alert tone="danger" title="Could Not Load Who Is Clocked In">
          You can still clock in or out: tap your name, enter your PIN and choose Clock In or Clock Out.
          {retryButton}
        </Alert>
      )}

      {/* A figure that depends on a failed load shows "-", never a made-up zero. */}
      <StatGrid columns={4}>
        <Stat label="Active Staff" value={employeesLoadFailed ? '-' : activeCount} />
        {/* Who is on shift is the good news the kiosk leads with, as it always has. */}
        <Stat
          label="Clocked In"
          value={sessionsLoadFailed ? '-' : clockedInCount}
          tone={sessionsLoadFailed ? 'default' : 'success'}
        />
        <Stat
          label="Not Clocked In"
          value={employeesLoadFailed || sessionsLoadFailed ? '-' : activeCount - clockedInCount}
        />
        <Stat label="On Leave" value={0} />
      </StatGrid>

      {!employeesLoadFailed && (
        <Section title="Tap to Clock In/Out">
          <div className="grid grid-cols-2 gap-3 shell:grid-cols-4 shell:gap-4">
            {employees.map((emp) => {
              const isClockedIn = clockedInIds.has(emp.employee_id)
              const session = sessions.find(s => s.employee_id === emp.employee_id)
              const state = isClockedIn ? 'in' : 'out'

              return (
                // A raw button, not the DS Button: each tile is a large grid cell holding an
                // avatar and three lines of text, which the fixed-height DS Button cannot hold.
                <button
                  key={emp.employee_id}
                  type="button"
                  className={cn(
                    'flex min-h-touch flex-col items-center gap-2 rounded-lg border-2 px-4 py-6 text-center shadow-sm',
                    'transition-[background,border-color,transform] duration-[120ms] hover:-translate-y-0.5',
                    'focus-visible:outline-hidden focus-visible:shadow-ring disabled:opacity-50',
                    KIOSK_TILE_CLASSES[state],
                  )}
                  onClick={() => handleClock(emp)}
                  disabled={isPending}
                >
                  <Avatar name={empName(emp)} size="lg" />
                  <span className="mt-1.5 text-sm font-semibold text-text-strong">{empName(emp)}</span>
                  <span className="text-meta text-text-muted">Staff</span>
                  <span className="mt-2 inline-flex items-center gap-1.5 text-meta text-text-muted">
                    <span className={cn('inline-block h-2 w-2 rounded-full', KIOSK_DOT_CLASSES[state])} aria-hidden="true" />
                    {sessionsLoadFailed
                      ? 'Status unavailable'
                      : isClockedIn ? `In since ${formatTime(session?.clock_in_at ?? '')}` : 'Not clocked in'}
                  </span>
                </button>
              )
            })}
          </div>
        </Section>
      )}

      <Modal
        open={pinOpen}
        onClose={closePin}
        title={pinTarget ? empName(pinTarget) : undefined}
        description={pinDescription}
        width="sm"
        footer={
          <>
            <Button
              type="button"
              variant="secondary"
              size="lg"
              className="min-h-touch sm:flex-1"
              onClick={closePin}
              disabled={isPending}
            >
              Cancel
            </Button>
            {sessionsLoadFailed ? (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  size="lg"
                  className="min-h-touch sm:flex-1"
                  onClick={() => submitPin('out')}
                  disabled={isPending}
                >
                  Clock Out
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  className="min-h-touch sm:flex-1"
                  onClick={() => submitPin('in')}
                  loading={isPending}
                >
                  Clock In
                </Button>
              </>
            ) : (
              <Button
                type="submit"
                form="timeclock-pin-form"
                variant="primary"
                size="lg"
                className="min-h-touch sm:flex-1"
                loading={isPending}
              >
                Confirm
              </Button>
            )}
          </>
        }
      >
        <form
          id="timeclock-pin-form"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            submitPin()
          }}
        >
          {/* autoFocus raises the iPad keyboard as the dialog opens: React focuses the field in
              the same commit as the tap, and the dialog keeps focus where it already is. */}
          <Input
            id="timeclock-pin"
            label="PIN"
            type="password"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={4}
            value={pin}
            onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 4))}
            className="h-14 text-center text-2xl tracking-[0.4em]"
            autoFocus
          />
        </form>
      </Modal>
    </KioskShell>
  )
}
