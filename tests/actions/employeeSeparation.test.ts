import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', () => ({ after: vi.fn((callback: () => void) => callback()) }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/audit-helpers', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/lib/email/employee-invite-emails', () => ({ sendSeparationStartedEmail: vi.fn() }))
vi.mock('@/lib/google-calendar-rota', () => ({ syncRotaWeekToCalendar: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/employees/separation', () => ({ finalizeEmployeeSeparation: vi.fn() }))

import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { beginEmployeeSeparation, getEmployeeSeparationPreview } from '@/app/actions/employeeSeparation'
import { getCurrentUser } from '@/lib/audit-helpers'
import { sendSeparationStartedEmail } from '@/lib/email/employee-invite-emails'
import { InviteEmailSendError } from '@/lib/employees/invite-email-failure'
import { createAdminClient } from '@/lib/supabase/admin'
import { finalizeEmployeeSeparation } from '@/lib/employees/separation'

const mockedPermission = checkUserPermission as unknown as Mock
const mockedAudit = logAuditEvent as unknown as Mock
const mockedUser = getCurrentUser as unknown as Mock
const mockedSendEmail = sendSeparationStartedEmail as unknown as Mock
const mockedAdmin = createAdminClient as unknown as Mock
const mockedFinalize = finalizeEmployeeSeparation as unknown as Mock

function employeeQuery(data: unknown, error: unknown = null) {
  return {
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue({ data, error }),
      }),
    }),
  }
}

function shiftsQuery(data: unknown, error: unknown = null) {
  const secondOrder = vi.fn().mockResolvedValue({ data, error })
  const firstOrder = vi.fn().mockReturnValue({ order: secondOrder })
  const gte = vi.fn().mockReturnValue({ order: firstOrder })
  const thirdEq = vi.fn().mockReturnValue({ gte })
  const secondEq = vi.fn().mockReturnValue({ eq: thirdEq })
  const firstEq = vi.fn().mockReturnValue({ eq: secondEq })
  return { select: vi.fn().mockReturnValue({ eq: firstEq }) }
}

// No bound at today: a last working day can be set in the past, and leave between it and today
// is removed when they are marked as Former, so the preview has to see it too. It is bounded below
// by the employment start date instead, and read in pages.
function leaveQuery(data: unknown, error: unknown = null) {
  const builder: Record<string, ReturnType<typeof vi.fn>> = {}
  for (const method of ['select', 'eq', 'in', 'gte', 'order']) builder[method] = vi.fn(() => builder)
  builder.range = vi.fn().mockResolvedValue({ data, error })
  return builder
}

function mutationClient(rpcData: unknown, rpcError: unknown = null) {
  const insert = vi.fn().mockResolvedValue({ error: null })
  const rpc = vi.fn().mockResolvedValue({ data: rpcData, error: rpcError })
  const from = vi.fn((table: string) => {
    if (table === 'employees') {
      return employeeQuery({
        email_address: 'alex@example.com',
        first_name: 'Alex',
        last_name: 'Rowe',
        employment_start_date: '2099-05-01',
        status: 'Active',
      })
    }
    if (table === 'employee_notes') return { insert }
    throw new Error(`Unexpected table: ${table}`)
  })
  return { from, rpc, insert }
}

describe('employee separation actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2099-05-13T11:00:00.000Z'))
    mockedPermission.mockResolvedValue(true)
    mockedUser.mockResolvedValue({ user_id: '00000000-0000-0000-0000-000000000099', user_email: 'manager@example.com' })
    mockedSendEmail.mockResolvedValue({ success: true })
    mockedAudit.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('loads only assigned shifts which have not started yet', async () => {
    let leave: ReturnType<typeof leaveQuery> | undefined
    const from = vi.fn((table: string) => {
      if (table === 'employees') return employeeQuery({ employment_start_date: '2099-05-01', status: 'Active' })
      if (table === 'rota_shifts') {
        return shiftsQuery([
          {
            id: '30000000-0000-0000-0000-000000000001',
            week_id: '10000000-0000-0000-0000-000000000001',
            shift_date: '2099-05-13',
            start_time: '11:00:00',
            end_time: '12:00:00',
            department: 'bar',
            name: 'Started',
            acceptance_status: 'accepted',
            rota_weeks: { status: 'published' },
          },
          {
            id: '30000000-0000-0000-0000-000000000002',
            week_id: '10000000-0000-0000-0000-000000000001',
            shift_date: '2099-05-13',
            start_time: '13:00:00',
            end_time: '17:00:00',
            department: 'bar',
            name: 'Later',
            acceptance_status: 'pending',
            rota_weeks: [{ status: 'published' }],
          },
        ])
      }
      if (table === 'leave_days') {
        leave = leaveQuery([
          { leave_date: '2099-05-20', leave_requests: { status: 'approved' } },
          { leave_date: '2099-05-27', leave_requests: [{ status: 'pending' }] },
        ])
        return leave
      }
      throw new Error(`Unexpected table: ${table}`)
    })
    mockedAdmin.mockReturnValue({ from })

    const result = await getEmployeeSeparationPreview('00000000-0000-0000-0000-000000000001')

    expect(result).toEqual({
      success: true,
      data: {
        employmentStartDate: '2099-05-01',
        shifts: [{
          id: '30000000-0000-0000-0000-000000000002',
          weekId: '10000000-0000-0000-0000-000000000001',
          shiftDate: '2099-05-13',
          startTime: '13:00:00',
          endTime: '17:00:00',
          department: 'bar',
          name: 'Later',
          weekStatus: 'published',
          acceptanceStatus: 'pending',
        }],
        futureLeaveDates: ['2099-05-20'],
        pendingLeaveDates: ['2099-05-27'],
      },
    })
    // Bounded below by the start of their employment, not by today, and read in pages.
    expect(leave!.gte).toHaveBeenCalledWith('leave_date', '2099-05-01')
    expect(leave!.range).toHaveBeenCalledWith(0, 999)
  })

  it('rejects a last working day on or before the employment start date', async () => {
    const client = mutationClient(null)
    mockedAdmin.mockReturnValue(client)

    const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
      employmentEndDate: '2099-05-01',
      shiftPolicy: 'work_remaining',
    })

    expect(result).toEqual({ success: false, error: 'Last working day must be after Friday, 1 May 2099.' })
    expect(client.rpc).not.toHaveBeenCalled()
  })

  it('starts separation, records the decision and emails only retained shifts', async () => {
    const retained = {
      id: '30000000-0000-0000-0000-000000000002',
      week_id: '10000000-0000-0000-0000-000000000001',
      shift_date: '2099-05-14',
      start_time: '09:00:00',
      end_time: '17:00:00',
      department: 'bar',
      name: 'Day',
      acceptance_status: 'accepted',
      week_status: 'published',
    }
    const released = {
      ...retained,
      id: '30000000-0000-0000-0000-000000000003',
      shift_date: '2099-05-16',
    }
    const client = mutationClient({
      state: 'started',
      retained_shifts: [retained],
      released_shifts: [released],
      affected_published_week_ids: [],
    })
    mockedAdmin.mockReturnValue(client)

    const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
      employmentEndDate: '2099-05-15',
      shiftPolicy: 'work_remaining',
      note: 'Notice given',
    })

    expect(result).toEqual({ success: true, retainedShiftCount: 1, releasedShiftCount: 1, markedFormer: false })
    // A last working day still ahead waits for the morning job.
    expect(mockedFinalize).not.toHaveBeenCalled()
    expect(client.rpc).toHaveBeenCalledWith('begin_employee_separation', expect.objectContaining({
      p_shift_policy: 'work_remaining',
      p_employment_end_date: '2099-05-15',
    }))
    expect(client.insert).toHaveBeenCalledWith(expect.objectContaining({
      note_text: expect.stringContaining('1 remaining shift retained; 1 released to open shifts.'),
    }))
    // The date as the employee page shows it, not the stored 2099-05-15.
    const noteText = client.insert.mock.calls[0][0].note_text as string
    expect(noteText).toContain('Last working day: 15 May 2099.')
    expect(noteText).not.toContain('2099-05-15')
    expect(mockedSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      shiftPolicy: 'work_remaining',
      remainingShifts: [expect.objectContaining({ id: retained.id, shiftDate: '2099-05-14' })],
    }))
    expect(mockedAudit).toHaveBeenCalledWith(expect.objectContaining({
      new_values: expect.objectContaining({ separation_shift_policy: 'work_remaining' }),
      additional_info: {
        retained_shift_ids: [retained.id],
        released_shift_ids: [released.id],
      },
    }))
  })

  describe('when the employee email does not go', () => {
    const released = {
      id: '30000000-0000-0000-0000-000000000003',
      week_id: '10000000-0000-0000-0000-000000000001',
      shift_date: '2099-05-14',
      start_time: '09:00:00',
      end_time: '17:00:00',
      department: 'bar',
      name: 'Day',
      acceptance_status: 'accepted',
      week_status: 'published',
    }

    async function beginWithFailedEmail(emailError: unknown) {
      const client = mutationClient({
        state: 'started',
        retained_shifts: [],
        released_shifts: [released],
        affected_published_week_ids: [],
      })
      mockedAdmin.mockReturnValue(client)
      mockedSendEmail.mockRejectedValue(emailError)
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
        employmentEndDate: '2099-05-15',
        shiftPolicy: 'release_remaining',
      })
      const logged = consoleError.mock.calls
      consoleError.mockRestore()
      return { client, result, logged }
    }

    it('keeps the committed release and says a refused email was not sent', async () => {
      const { client, result, logged } = await beginWithFailedEmail(
        new InviteEmailSendError('Resend 422: invalid to address'),
      )

      expect(result).toEqual({
        success: true,
        retainedShiftCount: 0,
        releasedShiftCount: 1,
        markedFormer: false,
        warning: 'Separation was started and the rota was updated, but the separation email was not sent because the email service did not accept it. Send it to them yourself.',
      })
      expect(client.rpc).toHaveBeenCalledTimes(1)
      expect(mockedSendEmail).toHaveBeenCalledTimes(1)
      // The provider's own text goes to the log, never to the screen.
      expect(JSON.stringify(result)).not.toContain('Resend 422')
      expect(logged).toContainEqual([
        '[beginEmployeeSeparation] Failed to send separation email:',
        { uncertain: false, code: null, message: 'Resend 422: invalid to address' },
      ])
    })

    // The provider may have taken it, so staff must not be told it was not sent, or to send it
    // again, until they have checked with the person. Nothing sends it again on its own.
    it('says an email we did not hear back about may have gone', async () => {
      const { result, logged } = await beginWithFailedEmail(
        new InviteEmailSendError('Resend timed out', { uncertain: true }),
      )

      expect(result).toEqual({
        success: true,
        retainedShiftCount: 0,
        releasedShiftCount: 1,
        markedFormer: false,
        warning: 'Separation was started and the rota was updated. We sent the separation email to alex@example.com, but we did not hear back from the email service, so it may have gone. Check with them before sending it again.',
      })
      expect(result.success && result.warning).not.toMatch(/not sent|could not be sent|send it to them yourself/i)
      expect(mockedSendEmail).toHaveBeenCalledTimes(1)
      expect(logged).toContainEqual([
        '[beginEmployeeSeparation] Failed to send separation email:',
        { uncertain: true, code: null, message: 'Resend timed out' },
      ])
    })

    it('says email sending is switched off when it is suspended', async () => {
      const { result } = await beginWithFailedEmail(
        new InviteEmailSendError('Email sending is currently suspended', { code: 'email_suspended' }),
      )

      expect(result).toEqual({
        success: true,
        retainedShiftCount: 0,
        releasedShiftCount: 1,
        markedFormer: false,
        warning: 'Separation was started and the rota was updated, but the separation email was not sent because email sending is switched off at the moment. Send it to them yourself.',
      })
    })

    it('says it was not sent when it failed before reaching the email service', async () => {
      const { result } = await beginWithFailedEmail(new Error('Invalid time value'))

      expect(result).toEqual({
        success: true,
        retainedShiftCount: 0,
        releasedShiftCount: 1,
        markedFormer: false,
        warning: 'Separation was started and the rota was updated, but the separation email was not sent because something went wrong before it could be sent. Send it to them yourself.',
      })
      expect(JSON.stringify(result)).not.toContain('Invalid time value')
    })
  })

  describe('when the last working day has already passed', () => {
    function startedClient() {
      const client = mutationClient({
        state: 'started',
        retained_shifts: [],
        released_shifts: [],
        affected_published_week_ids: [],
      })
      mockedAdmin.mockReturnValue(client)
      return client
    }

    it('marks them as Former at once, as the morning job would', async () => {
      const client = startedClient()
      mockedFinalize.mockResolvedValue({ success: true, employmentEndDate: '2099-05-10', authUserDeleted: true })

      const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
        employmentEndDate: '2099-05-10',
        shiftPolicy: 'release_remaining',
      })

      expect(result).toEqual({ success: true, retainedShiftCount: 0, releasedShiftCount: 0, markedFormer: true })
      expect(mockedFinalize).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001', {
        adminClient: client,
        actorUser: { user_id: '00000000-0000-0000-0000-000000000099', user_email: 'manager@example.com' },
        source: 'manual',
        blockShiftsOnOrAfterToday: true,
      })
    })

    it('passes on what needs a follow-up once they are Former', async () => {
      startedClient()
      mockedFinalize.mockResolvedValue({
        success: true,
        employmentEndDate: '2099-05-10',
        authUserDeleted: false,
        warning: 'They clocked in on 12 May 2099, after their last working day of 10 May 2099. Check that date and their final pay.',
      })

      const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
        employmentEndDate: '2099-05-10',
        shiftPolicy: 'release_remaining',
      })

      expect(result).toEqual(expect.objectContaining({
        success: true,
        markedFormer: true,
        warning: 'They clocked in on 12 May 2099, after their last working day of 10 May 2099. Check that date and their final pay.',
      }))
    })

    it('keeps the separation and says so when they cannot be marked as Former yet', async () => {
      startedClient()
      mockedFinalize.mockResolvedValue({
        success: false,
        error: 'This employee is currently clocked in. Clock them out before marking them as Former.',
        code: 'open_timeclock_session',
      })

      const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
        employmentEndDate: '2099-05-10',
        shiftPolicy: 'release_remaining',
      })

      expect(result).toEqual({
        success: true,
        retainedShiftCount: 0,
        releasedShiftCount: 0,
        markedFormer: false,
        warning: 'Their last working day has passed, but they could not be marked as Former yet: This employee is currently clocked in. Clock them out before marking them as Former. The job that runs each morning will try again.',
      })
    })

    it('leaves a last working day of today to the morning job', async () => {
      startedClient()

      const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
        employmentEndDate: '2099-05-13',
        shiftPolicy: 'release_remaining',
      })

      expect(result).toEqual(expect.objectContaining({ success: true, markedFormer: false }))
      expect(mockedFinalize).not.toHaveBeenCalled()
    })
  })

  it('reports a database failure without sending an email', async () => {
    const client = mutationClient(null, { code: 'XX000', message: 'transaction failed', details: null, hint: null })
    mockedAdmin.mockReturnValue(client)

    const result = await beginEmployeeSeparation('00000000-0000-0000-0000-000000000001', {
      employmentEndDate: '2099-05-15',
      shiftPolicy: 'release_remaining',
    })

    expect(result).toEqual({ success: false, error: 'Failed to start separation and update the rota.' })
    expect(mockedSendEmail).not.toHaveBeenCalled()
  })
})
