// The roster's one Add employee button, which asks how to add someone, and the invite dates on an
// Onboarding row so an expired link stands out.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  resendInvite: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/employees',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/contexts/PermissionContext', () => ({ usePermissions: () => ({ hasPermission: () => false }) }))
vi.mock('@/app/actions/employeeExport', () => ({ exportEmployees: vi.fn() }))
vi.mock('@/app/actions/employeeInvite', () => ({
  sendPortalInvite: vi.fn(),
  resendInvite: mocks.resendInvite,
  inviteEmployee: vi.fn(),
}))
vi.mock('@/ds', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/ds')>()
  return { ...original, toast: mocks.toast }
})

import EmployeesClient from '@/app/(authenticated)/employees/_components/EmployeesClient'
import type { EmployeeRosterResult } from '@/app/actions/employeeQueries'

beforeAll(() => {
  window.matchMedia = window.matchMedia || ((query: string) => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList)
})

beforeEach(() => vi.clearAllMocks())

const roster: EmployeeRosterResult = {
  employees: [
    {
      employee_id: 'e1', first_name: null, last_name: null, preferred_name: null, email_address: 'new@example.com',
      job_title: null, employment_start_date: '2026-12-01', status: 'Onboarding', auth_user_id: null,
      holiday_days_current_year: 0,
    },
    {
      employee_id: 'e2', first_name: null, last_name: null, preferred_name: null, email_address: 'other@example.com',
      job_title: null, employment_start_date: '2026-12-01', status: 'Onboarding', auth_user_id: null,
      holiday_days_current_year: 0,
    },
  ] as unknown as EmployeeRosterResult['employees'],
  pagination: { page: 1, pageSize: 50, totalCount: 2, totalPages: 1 },
  statusCounts: { all: 2, active: 0, former: 0, onboarding: 2, startedSeparation: 0 },
  filters: { statusFilter: 'Onboarding', searchTerm: '' },
}

const permissions = { canCreate: true, canExport: false, canEdit: true }

describe('Add employee on the roster', () => {
  it('is one button that asks whether to invite them or enter the details', async () => {
    render(<EmployeesClient initialData={roster} permissions={permissions} />)
    expect(screen.queryByRole('button', { name: 'Invite Employee' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New Employee' })).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Add employee' })[0])
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /Enter details myself/ }))
    expect(mocks.push).toHaveBeenCalledWith('/employees/new')
  })

  it('opens the invite form from the invite choice', async () => {
    render(<EmployeesClient initialData={roster} permissions={permissions} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Add employee' })[0])
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Invite them to fill in their details/ }))
    expect(await screen.findByRole('button', { name: 'Send Invite' })).toBeInTheDocument()
  })
})

describe('invite dates on Onboarding rows', () => {
  it('says when the invite went and when it runs out, or that there is none, with Resend Invite', async () => {
    mocks.resendInvite.mockResolvedValue({ type: 'success', message: 'Invite resent to new@example.com.' })
    render(
      <EmployeesClient
        initialData={roster}
        permissions={permissions}
        pendingInvites={{ e1: { sentAt: '2020-01-01T10:00:00Z', expiresAt: '2020-01-08T10:00:00Z' } }}
      />,
    )

    expect(screen.getByText('Invite sent 1 Jan 2020, expired 8 Jan 2020')).toBeInTheDocument()
    expect(screen.getByText('No invite link pending')).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Resend Invite' })[0])
    await waitFor(() => expect(mocks.resendInvite).toHaveBeenCalledWith('e1'))
    expect(await screen.findByText('Invite sent')).toBeInTheDocument()
  })
})
