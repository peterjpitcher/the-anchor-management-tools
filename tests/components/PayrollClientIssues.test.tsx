import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import PayrollClient from '@/app/(authenticated)/rota/payroll/PayrollClient'
import { reopenPayrollMonth } from '@/app/actions/payroll'
import type { PayrollMonthApproval } from '@/app/actions/payroll'
import type { PayrollRow } from '@/lib/rota/excel-export'

vi.mock('@/ds/primitives/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

vi.mock('@/app/actions/payroll', () => ({
  approvePayrollMonth: vi.fn(),
  sendPayrollEmail: vi.fn(),
  updatePayrollPeriod: vi.fn(),
  upsertShiftNote: vi.fn(),
  updatePayrollRowTimes: vi.fn(),
  deletePayrollRow: vi.fn(),
  reopenPayrollMonth: vi.fn(),
}))

const base: PayrollRow = {
  employeeName: 'Amanda Jones',
  employeeId: 'employee-1',
  date: '2026-07-05',
  department: 'bar',
  plannedHours: 6,
  actualHours: 6,
  hourlyRate: 12.71,
  totalPay: 76.26,
  flags: '',
  plannedStart: '16:00',
  plannedEnd: '22:00',
  actualStart: '16:00',
  actualEnd: '22:00',
  shiftId: 'shift-1',
  sessionId: 'session-1',
  note: null,
  sessionNote: null,
  sessionReviewed: true,
}

const SENT: PayrollMonthApproval = {
  id: 'a1', year: 2026, month: 7, approved_at: '2026-07-25T09:00:00Z', approved_by: 'u1', snapshot: null,
  email_sent_at: '2026-07-26T09:00:00Z', email_sent_by: 'u1', stale_since: null,
}

function renderPayroll(rows: PayrollRow[], options: { canApprove?: boolean; approval?: PayrollMonthApproval | null } = {}) {
  render(
    <PayrollClient
      layout={{ title: 'Rota', subtitle: 'Payroll: July 2026', navItems: [] }}
      year={2026}
      month={7}
      rows={rows}
      employees={[]}
      approval={options.approval ?? null}
      period={{ id: 'period-1', year: 2026, month: 7, period_start: '2026-06-25', period_end: '2026-07-24' }}
      canApprove={options.canApprove ?? true}
      canSend={false}
      canExport={false}
      monthOptions={[{ label: 'July 2026', value: '?year=2026&month=7' }]}
    />,
  )
}

describe('PayrollClient issues and locking', () => {
  beforeEach(() => vi.clearAllMocks())

  it('lists the blockers and disables approval until they are sorted', () => {
    renderPayroll([
      { ...base, flags: 'still_clocked_in, not_checked', actualEnd: null },
      { ...base, employeeName: 'Ben Smith', employeeId: 'employee-2', hourlyRate: null, date: '2026-07-06' },
    ])

    expect(screen.getByRole('heading', { name: 'Issues' })).toBeInTheDocument()
    expect(screen.getByText('Still clocked in')).toBeInTheDocument()
    expect(screen.getByText('No pay rate')).toBeInTheDocument()
    const approveButtons = screen.getAllByRole('button', { name: 'Approve Payroll' })
    expect(approveButtons.length).toBeGreaterThan(0)
    for (const button of approveButtons) expect(button).toBeDisabled()
  })

  it('jumps to the day when an issue is clicked', () => {
    renderPayroll([{ ...base, hourlyRate: null }])

    expect(screen.queryByRole('button', { name: 'Edit worked times' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Amanda Jones, / }))
    expect(screen.getByRole('button', { name: 'Edit worked times' })).toBeInTheDocument()
  })

  it('hides row actions from someone who cannot approve', () => {
    renderPayroll([base], { canApprove: false })
    fireEvent.click(screen.getByRole('button', { name: 'Expand All' }))
    expect(screen.queryByRole('button', { name: 'Edit worked times' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete row' })).not.toBeInTheDocument()
  })

  it('locks a sent month and offers to reopen it, saying when it changed since', async () => {
    vi.mocked(reopenPayrollMonth).mockResolvedValue({ success: true })
    renderPayroll([base], { approval: { ...SENT, stale_since: '2026-07-28T09:00:00Z' } })

    expect(screen.getByText('Changed since sent: reopen and resend')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Expand All' }))
    expect(screen.queryByRole('button', { name: 'Edit worked times' })).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Reopen Payroll' })[0])
    const dialog = await screen.findByRole('dialog', { name: 'Reopen Payroll' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reopen' }))
    expect(await screen.findByText('Pending approval')).toBeInTheDocument()
    expect(reopenPayrollMonth).toHaveBeenCalledWith(2026, 7)
  })
})
