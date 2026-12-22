import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import EmployeeTillTab from '@/components/features/employees/EmployeeTillTab'

// The Till panel on the employee page. The server action is stubbed; the panel must show a failed
// save as an error, offer the approval phone only for a manager, and never show a form it could
// not load (a save would then overwrite the stored settings with the defaults).

const updateMock = vi.hoisted(() => vi.fn())
const refreshMock = vi.hoisted(() => vi.fn())

vi.mock('@/app/actions/till-staff-access', () => ({ updateTillStaffAccess: updateMock }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock, push: vi.fn() }) }))

const EMPLOYEE = '00000000-0000-4000-8000-000000000001'
const DEFAULTS = { tillRole: 'staff' as const, isEnabled: true, approvalPhone: null, saved: false }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('EmployeeTillTab', () => {
  it('shows the phone for till approvals only when the role is Manager', async () => {
    const user = userEvent.setup()
    render(<EmployeeTillTab employeeId={EMPLOYEE} settings={DEFAULTS} loadError={null} />)

    expect(screen.queryByLabelText('Phone for till approvals')).toBeNull()
    await user.selectOptions(screen.getByLabelText('Till role'), 'manager')
    expect(screen.getByLabelText('Phone for till approvals')).toBeTruthy()
  })

  it('saves the role, the switch and the phone', async () => {
    const user = userEvent.setup()
    updateMock.mockResolvedValue({ success: true })
    render(<EmployeeTillTab employeeId={EMPLOYEE} settings={DEFAULTS} loadError={null} />)

    await user.selectOptions(screen.getByLabelText('Till role'), 'manager')
    await user.type(screen.getByLabelText('Phone for till approvals'), '07700 900123')
    await user.click(screen.getByRole('switch'))
    await user.click(screen.getByRole('button', { name: /save till access/i }))

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect(updateMock).toHaveBeenCalledWith({ employeeId: EMPLOYEE, tillRole: 'manager', isEnabled: false, approvalPhone: '07700 900123' })
    // The action revalidates the page itself, so the tab does not refresh it a second time.
    await act(async () => {})
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows the error when the save fails in the database', async () => {
    const user = userEvent.setup()
    updateMock.mockResolvedValue({ error: 'Could not save till access. Please try again.' })
    render(<EmployeeTillTab employeeId={EMPLOYEE} settings={DEFAULTS} loadError={null} />)

    await user.click(screen.getByRole('button', { name: /save till access/i }))

    expect(await screen.findByText('Could not save till access. Please try again.')).toBeTruthy()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows the error when the save cannot reach the server', async () => {
    const user = userEvent.setup()
    updateMock.mockRejectedValue(new Error('network'))
    render(<EmployeeTillTab employeeId={EMPLOYEE} settings={DEFAULTS} loadError={null} />)

    await user.click(screen.getByRole('button', { name: /save till access/i }))

    expect(await screen.findByText('Could not save till access. Please try again.')).toBeTruthy()
  })

  it('shows a load failure instead of the form', () => {
    render(<EmployeeTillTab employeeId={EMPLOYEE} settings={null} loadError="Could not load till access. Refresh the page to try again." />)

    expect(screen.getByText('Could not load till access. Refresh the page to try again.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /save till access/i })).toBeNull()
  })
})
