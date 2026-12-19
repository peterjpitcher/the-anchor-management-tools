import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/app/actions/rbac', () => ({ getUserPermissions: vi.fn() }))

import { PermissionProvider, usePermissions } from '@/contexts/PermissionContext'

function Probe() {
  const { hasPermission } = usePermissions()
  return (
    <div>
      <span>events:view {String(hasPermission('events', 'view'))}</span>
      <span>settings:manage {String(hasPermission('settings', 'manage'))}</span>
    </div>
  )
}

describe('PermissionProvider', () => {
  it('answers from the permission rows', () => {
    render(
      <PermissionProvider initialPermissions={[{ module_name: 'events', action: 'view' } as never]}>
        <Probe />
      </PermissionProvider>,
    )
    expect(screen.getByText('events:view true')).toBeInTheDocument()
    expect(screen.getByText('settings:manage false')).toBeInTheDocument()
  })

  it('treats a super admin as holding everything, even with no rows', () => {
    render(
      <PermissionProvider initialPermissions={[]} isSuperAdmin>
        <Probe />
      </PermissionProvider>,
    )
    expect(screen.getByText('events:view true')).toBeInTheDocument()
    expect(screen.getByText('settings:manage true')).toBeInTheDocument()
  })
})
