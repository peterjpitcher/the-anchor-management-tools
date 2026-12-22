import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { toast } from '@/ds/primitives/Toast'
import FohClockWidget from '@/app/(authenticated)/table-bookings/foh/FohClockWidget'
import { clockIn, clockOut, getOpenSessions, type OpenSessionSummary } from '@/app/actions/timeclock'

vi.mock('@/app/actions/timeclock', () => ({
  clockIn: vi.fn(),
  clockOut: vi.fn(),
  getOpenSessions: vi.fn(),
}))

// The widget uses the design system's toast (@/ds), not react-hot-toast directly.
vi.mock('@/ds/primitives/Toast', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

// clockIn and clockOut return only these three columns (OPEN_SESSION_COLUMNS).
const session: OpenSessionSummary = {
  id: 'session-1',
  employee_id: 'emp-1',
  clock_in_at: '2026-06-25T09:00:00.000Z',
}

const employees = [
  {
    employee_id: 'emp-1',
    first_name: 'Alice',
    last_name: 'Jones',
    preferred_name: null,
  },
]

describe('FohClockWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('clocks in from the manager kiosk without asking for a PIN', async () => {
    vi.mocked(clockIn).mockResolvedValue({ success: true, data: session })

    render(<FohClockWidget employees={employees} initialSessions={[]} />)

    fireEvent.click(screen.getByRole('button', { name: 'Clock In' }))

    const dialog = screen.getByRole('dialog', { name: 'Clock In' })
    fireEvent.change(within(dialog).getByRole('combobox', { name: "Who's clocking in?" }), {
      target: { value: 'emp-1' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clock In' }))

    await waitFor(() => {
      expect(clockIn).toHaveBeenCalledWith('emp-1')
    })
    expect(toast.error).not.toHaveBeenCalledWith('Enter your timeclock PIN.')
  })

  it('clocks out from the manager kiosk without asking for a PIN', async () => {
    vi.mocked(clockOut).mockResolvedValue({
      success: true,
      data: session,
    })

    render(
      <FohClockWidget
        employees={employees}
        initialSessions={[{ ...session, employee_name: 'Alice Jones' }]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Alice Jones/ }))

    const dialog = screen.getByRole('dialog', { name: 'Clock Out' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, clock out' }))

    await waitFor(() => {
      expect(clockOut).toHaveBeenCalledWith('emp-1')
    })
  })

  it('reads who is clocked in again when the iPad comes back to the screen', async () => {
    vi.mocked(getOpenSessions).mockResolvedValue({
      success: true,
      data: [{ ...session, employee_name: 'Alice Jones' }],
    })

    render(<FohClockWidget employees={employees} initialSessions={[]} />)
    expect(screen.queryByRole('button', { name: /Alice Jones/ })).toBeNull()

    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })

    expect(getOpenSessions).toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: /Alice Jones/ })).toBeInTheDocument()
  })
})
