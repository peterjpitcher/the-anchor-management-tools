// How the employee record loads and refreshes.
//
// - The phone note sheet used a React 19 form action, which reset the form on every submit, so a
//   refused note was lost. It now shares the Notes card's hook and keeps the text.
// - Note, document and contact saves refreshed the page from the client as well as revalidating
//   it in the action. The action's revalidation is now the only refresh.
// - Ticking an onboarding item revalidated the whole page and then re-read the checklist. It now
//   updates its own row from the saved result.
// - Recent Changes loaded in the browser after hydration, read 30 days and kept five. It now loads
//   on the server and asks for five.
// - The Holidays tab read every year's requests up front. It now reads a year when it is chosen.
// - Notes come a page at a time, with "Show older notes".
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const refreshMock = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock, push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/app/actions/employeeActions', () => ({
  addEmployeeNote: vi.fn(),
  updateOnboardingChecklist: vi.fn(),
  getOnboardingProgress: vi.fn(),
}))
vi.mock('@/app/actions/employee-history', () => ({ getEmployeeChangesSummary: vi.fn() }))
vi.mock('@/app/actions/employee-profile', () => ({
  getEmployeeHolidaysTabData: vi.fn(),
  getEmployeePayTabData: vi.fn(),
  getEmployeeReliabilityTabData: vi.fn(),
  getEmployeeNotesPage: vi.fn(),
  getEmployeeAttachmentsPage: vi.fn(),
}))
vi.mock('@/app/actions/leave', () => ({ getLeaveRequests: vi.fn(), bookApprovedHoliday: vi.fn() }))
vi.mock('@/app/actions/signing', () => ({ getSigningDocumentsForSubject: vi.fn() }))
vi.mock('@/app/actions/till-staff-access', () => ({ getTillStaffAccess: vi.fn(), updateTillStaffAccess: vi.fn() }))
vi.mock('@/app/actions/pay-bands', () => ({}))

import { addEmployeeNote, getOnboardingProgress, updateOnboardingChecklist } from '@/app/actions/employeeActions'
import { getEmployeeChangesSummary } from '@/app/actions/employee-history'
import { getEmployeeHolidaysTabData, getEmployeeNotesPage } from '@/app/actions/employee-profile'
import { getLeaveRequests } from '@/app/actions/leave'
import { QuickAddNoteSheet } from '@/app/(authenticated)/employees/[employee_id]/_components/QuickAddNoteSheet'
import { LazyEmployeeHolidaysTab } from '@/app/(authenticated)/employees/[employee_id]/_components/LazyEmployeeTabs'
import AddEmployeeNoteForm from '@/components/features/employees/AddEmployeeNoteForm'
import EmployeeNotesList from '@/components/features/employees/EmployeeNotesList'
import OnboardingChecklistTab, { applyChecklistChange } from '@/components/features/employees/OnboardingChecklistTab'
import { EmployeeRecentChanges } from '@/components/features/employees/EmployeeRecentChanges'

const EMPLOYEE_ID = '00000000-0000-4000-8000-000000000001'

beforeAll(() => {
  window.matchMedia = window.matchMedia || ((query: string) => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList)
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('adding a note', () => {
  it('keeps a refused note in the phone sheet', async () => {
    ;(addEmployeeNote as Mock).mockResolvedValue({ type: 'error', message: 'Invalid data', errors: { note_text: ['Too long.'] } })
    render(<QuickAddNoteSheet employeeId={EMPLOYEE_ID} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add Note' }))
    const dialog = await screen.findByRole('dialog')
    const box = within(dialog).getByLabelText('Note')
    fireEvent.change(box, { target: { value: 'Covered the late shift' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Note' }))

    await waitFor(() => expect(within(dialog).getByText('Too long.')).toBeInTheDocument())
    expect(within(dialog).getByLabelText('Note')).toHaveValue('Covered the late shift')
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('closes the phone sheet once the note saves, without a second refresh', async () => {
    ;(addEmployeeNote as Mock).mockResolvedValue({ type: 'success', message: 'Note added successfully.' })
    render(<QuickAddNoteSheet employeeId={EMPLOYEE_ID} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add Note' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Note'), { target: { value: 'Covered the late shift' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Note' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(addEmployeeNote).toHaveBeenCalledTimes(1)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('clears the Notes card box once the note saves, without a second refresh', async () => {
    ;(addEmployeeNote as Mock).mockResolvedValue({ type: 'success', message: 'Note added successfully.' })
    render(<AddEmployeeNoteForm employeeId={EMPLOYEE_ID} />)

    const box = screen.getByLabelText('Add a note')
    fireEvent.change(box, { target: { value: 'Asked for more shifts' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add Note' }))

    await waitFor(() => expect(box).toHaveValue(''))
    expect(refreshMock).not.toHaveBeenCalled()
  })
})

describe('the onboarding checklist', () => {
  const progress = {
    completed: 0,
    total: 2,
    percentage: 0,
    items: [
      { field: 'wheniwork_invite_sent', label: 'Rota app invite sent', completed: false, date: null },
      { field: 'flow_onboarding_started', label: 'Flow training started', completed: false, date: null },
    ],
  }

  it('works out the totals again for one changed item', () => {
    const next = applyChecklistChange(progress, 'flow_onboarding_started', { completed: true, date: '2026-12-19' })
    expect(next).toMatchObject({ completed: 1, total: 2, percentage: 50 })
    expect(next.items[1]).toMatchObject({ completed: true, date: '2026-12-19' })
  })

  it('updates the ticked row from the saved result, without reading the checklist again', async () => {
    ;(getOnboardingProgress as Mock).mockResolvedValue({ data: progress })
    ;(updateOnboardingChecklist as Mock).mockResolvedValue({ success: true, data: { completed: true, date: '2026-12-19' } })
    render(<OnboardingChecklistTab employeeId={EMPLOYEE_ID} canEdit />)

    const box = await screen.findByLabelText('Flow training started')
    fireEvent.click(box)

    await waitFor(() => expect(screen.getByText('1 of 2 tasks completed')).toBeInTheDocument())
    expect(updateOnboardingChecklist).toHaveBeenCalledWith(EMPLOYEE_ID, 'flow_onboarding_started', true)
    expect(getOnboardingProgress).toHaveBeenCalledTimes(1)
  })
})

describe('Recent Changes', () => {
  it('loads on the server and asks for five rows only', async () => {
    ;(getEmployeeChangesSummary as Mock).mockResolvedValue({
      success: true,
      data: [{ change_date: '2026-12-18T10:00:00Z', changed_by: 'manager@example.com', operation_type: 'update', fields_changed: [], summary: 'Updated 1 field(s): job title' }],
    })

    render(await EmployeeRecentChanges({ employeeId: EMPLOYEE_ID }))

    expect(getEmployeeChangesSummary).toHaveBeenCalledWith(EMPLOYEE_ID, undefined, undefined, 5)
    expect(screen.getByText('Updated 1 field(s): job title')).toBeInTheDocument()
  })

  it('says a failed load failed, never "no changes"', async () => {
    ;(getEmployeeChangesSummary as Mock).mockResolvedValue({ error: 'Failed to fetch employee changes' })
    render(await EmployeeRecentChanges({ employeeId: EMPLOYEE_ID }))
    expect(screen.getByText('Recent changes are temporarily unavailable.')).toBeInTheDocument()
    expect(screen.queryByText('No changes in the last 30 days')).toBeNull()
  })
})

describe('the Holidays tab', () => {
  const request = (id: string, holidayYear: number) => ({
    id, employee_id: EMPLOYEE_ID, start_date: `${holidayYear}-07-01`, end_date: `${holidayYear}-07-02`,
    status: 'approved', holiday_year: holidayYear, leave_type: 'annual_leave', leave_origin: null, note: `Trip ${holidayYear}`,
    created_at: `${holidayYear}-06-01T00:00:00Z`,
  })

  it('loads when opened, then reads another year only when that year is chosen', async () => {
    ;(getEmployeeHolidaysTabData as Mock).mockResolvedValue({
      data: {
        leaveRequests: [request('r2026', 2026)],
        holidayYear: 2026,
        leaveDays: [{ request_id: 'r2025', leave_date: '2025-07-01', status: 'approved', leave_type: 'annual_leave', consumes_allowance: true }],
        paySettings: null,
        rotaSettings: { holidayYearStartMonth: 4, holidayYearStartDay: 1, defaultHolidayDays: 28 },
        canCreateLeave: true,
        loadError: null,
      },
    })
    ;(getLeaveRequests as Mock).mockResolvedValue({ success: true, data: [request('r2025', 2025)] })

    render(<LazyEmployeeHolidaysTab employeeId={EMPLOYEE_ID} isFormer={false} onboardingTimeOff={null} />)

    expect(await screen.findByText(/Trip 2026/)).toBeInTheDocument()
    expect(getLeaveRequests).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByRole('radio', { name: '2025/26' }))
    })

    await waitFor(() => expect(screen.getByText(/Trip 2025/)).toBeInTheDocument())
    expect(getLeaveRequests).toHaveBeenCalledWith({ employeeId: EMPLOYEE_ID, holidayYear: 2025 })
  })
})

describe('the notes list', () => {
  const note = (id: string, text: string) => ({
    note_id: id, employee_id: EMPLOYEE_ID, note_text: text, created_at: '2026-12-01T10:00:00Z',
    created_by_user_id: null, author_name: 'System',
  })

  it('offers older notes past the first page, and reads them from where the list ends', async () => {
    ;(getEmployeeNotesPage as Mock).mockResolvedValue({ data: { notes: [note('n2', 'An older note')], hasMore: false } })
    render(<EmployeeNotesList employeeId={EMPLOYEE_ID} notes={[note('n1', 'The newest note')] as never} hasMore />)

    fireEvent.click(screen.getByRole('button', { name: 'Show older notes' }))

    expect(await screen.findByText('An older note')).toBeInTheDocument()
    expect(getEmployeeNotesPage).toHaveBeenCalledWith(EMPLOYEE_ID, 1)
    expect(screen.queryByRole('button', { name: 'Show older notes' })).toBeNull()
  })
})
