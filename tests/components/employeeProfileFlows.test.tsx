// The employee profile's flows: a Former record is read-only, a current employee with no login can
// be sent a portal invite from the header, and the open tab is kept in the address.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sendPortalInvite: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

vi.mock('next/navigation', () => ({
  useParams: () => ({ employee_id: 'emp-7' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({ loading: false, hasPermission: () => false }),
}))
vi.mock('@/app/actions/employeeSeparation', () => ({
  getEmployeeSeparationPreview: vi.fn(),
  beginEmployeeSeparation: vi.fn(),
  cancelEmployeeSeparation: vi.fn(),
}))
vi.mock('@/app/actions/employeeInvite', () => ({
  resendInvite: vi.fn(),
  revokeEmployeeAccess: vi.fn(),
  sendPortalInvite: mocks.sendPortalInvite,
}))
vi.mock('@/app/actions/employeeActions', () => ({ deleteEmployee: vi.fn() }))
vi.mock('@/app/actions/employeeRehire', () => ({ rehireEmployee: vi.fn() }))
vi.mock('@/ds', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/ds')>()
  return { ...original, toast: mocks.toast }
})

import { EmployeeHeaderActions } from '@/app/(authenticated)/employees/[employee_id]/_components/EmployeeHeaderActions'
import { EmployeeDetailTabs } from '@/app/(authenticated)/employees/[employee_id]/_components/EmployeeDetailTabs'

function renderHeader(status: string, hasLogin: boolean) {
  return render(
    <EmployeeHeaderActions
      employeeId="emp-7"
      employeeName="Sam Example"
      status={status}
      employmentStartDate="2026-01-01"
      employmentEndDate={status === 'Former' ? '2026-06-01' : null}
      canEdit
      canDelete
      hasLogin={hasLogin}
    />,
  )
}

describe('employee header actions', () => {
  beforeEach(() => vi.clearAllMocks())

  it('offers no Edit on a Former record, but keeps the document downloads', () => {
    renderHeader('Former', false)
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download agreement (unsigned)' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send portal invite' })).not.toBeInTheDocument()
  })

  it('still offers Rehire on a Former record to someone who can edit employees', () => {
    renderHeader('Former', false)
    expect(screen.getAllByRole('button', { name: /Rehire/ }).length).toBeGreaterThan(0)
  })

  it('offers Send portal invite to a current employee with no login, once', async () => {
    mocks.sendPortalInvite.mockResolvedValue({ type: 'success', message: 'Portal invite sent to sam@example.com.' })
    // Onboarding-free Active employee with Begin Separation: more than three actions, so open More.
    renderHeader('Active', false)
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Send portal invite' }))

    await waitFor(() => expect(mocks.sendPortalInvite).toHaveBeenCalledWith('emp-7'))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Portal invite sent to sam@example.com.'))
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: 'Send portal invite' })).not.toBeInTheDocument()
  })

  it('does not offer a portal invite to someone who already has a login', () => {
    renderHeader('Active', true)
    expect(screen.getByRole('link', { name: 'Edit' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: 'Send portal invite' })).not.toBeInTheDocument()
  })
})

describe('employee detail tabs and the address', () => {
  it('writes the chosen tab to the address without a server round trip', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState')
    render(
      <EmployeeDetailTabs
        tabs={[
          { key: 'details', label: 'Details', content: <p>Details panel</p> },
          { key: 'financial', label: 'Financial', content: <p>Financial panel</p> },
        ]}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Financial' }))

    expect(screen.getByText('Financial panel')).toBeInTheDocument()
    expect(replaceState).toHaveBeenCalledWith(null, '', expect.stringContaining('?tab=financial'))
    replaceState.mockRestore()
  })
})
