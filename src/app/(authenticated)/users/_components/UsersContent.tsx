'use client'

import { useMemo, useState } from 'react'
import type { Role, UserSummaryWithRoles } from '@/types/rbac'
import { formatDateInLondon, formatDateTimeInLondon } from '@/lib/dateUtils'

import {
  Card,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/ds'
import {
  Avatar,
  Badge,
  SearchInput,
  Select,
  Empty,
  RowActions,
} from '@/ds'
import { Icon } from '@/ds/icons'
import UserRolesModal from '../components/UserRolesModal'
import { ROLE_NAME_BADGE_TONE, ROLE_NONE_TONE } from '../../roles/_shared/status-ui'

interface UsersContentProps {
  users: UserSummaryWithRoles[]
  roles: Role[]
  canManageRoles: boolean
}

function buildRoleOptions(users: UserSummaryWithRoles[], roles: Role[]) {
  const rolesById = new Map<string, string>()

  for (const role of roles) {
    rolesById.set(role.id, role.name)
  }

  for (const user of users) {
    for (const role of user.roles ?? []) {
      rolesById.set(role.id, role.name)
    }
  }

  return [
    { value: 'all', label: 'All roles' },
    ...Array.from(rolesById.entries())
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => ({ value, label })),
  ]
}

export function UsersContent({ users, roles, canManageRoles }: UsersContentProps): React.JSX.Element {
  const [searchQuery, setSearchQuery] = useState('')
  const [roleFilter, setRoleFilter] = useState('all')
  const [selectedUser, setSelectedUser] = useState<UserSummaryWithRoles | null>(null)
  const [isRolesModalOpen, setIsRolesModalOpen] = useState(false)
  const roleOptions = useMemo(() => buildRoleOptions(users, roles), [users, roles])

  const filteredUsers = users.filter((user) => {
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase()
      const emailMatch = (user.email || '').toLowerCase().includes(q)
      const idMatch = user.id.toLowerCase().includes(q)
      if (!emailMatch && !idMatch) return false
    }

    if (roleFilter !== 'all' && !(user.roles ?? []).some((role) => role.id === roleFilter)) {
      return false
    }

    return true
  })

  const handleManageRoles = (user: UserSummaryWithRoles) => {
    setSelectedUser(user)
    setIsRolesModalOpen(true)
  }

  // A fragment, so the filters and the table are page blocks spaced by PageLayout.
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <SearchInput
          value={searchQuery}
          onChange={setSearchQuery}
          placeholder="Search users..."
          aria-label="Search users"
          className="w-full sm:w-64"
        />
        <Select
          aria-label="Filter by role"
          options={roleOptions}
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="w-full sm:w-40"
        />
      </div>

      {filteredUsers.length === 0 ? (
        <Card>
          {searchQuery.trim() || roleFilter !== 'all' ? (
            <Empty
              size="sm"
              title="No users match these filters"
              description="Try a different search or role."
            />
          ) : (
            <Empty
              size="sm"
              title="No users yet"
              description="Staff accounts appear here once an employee has been invited from their employee record."
            />
          )}
        </Card>
      ) : (
        <Card padding="none">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Created</TableHead>
                <TableHead>Last Sign In</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredUsers.map((user) => (
                <TableRow key={user.id}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Avatar name={user.email || 'User'} size="sm" />
                      <div className="min-w-0">
                        <p className="text-ui font-medium text-text-strong truncate">
                          {user.email}
                        </p>
                        <p className="text-meta text-text-muted truncate">
                          {user.id}
                        </p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1.5">
                      {(user.roles ?? []).length > 0 ? (
                        user.roles.map((role) => (
                          <Badge key={role.id} tone={ROLE_NAME_BADGE_TONE[role.is_system ? 'system' : 'custom']}>
                            {role.name}
                          </Badge>
                        ))
                      ) : (
                        <Badge tone={ROLE_NONE_TONE}>No roles</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className="text-ui text-text-muted">
                      {formatDateInLondon(user.created_at, { day: 'numeric', month: 'short', year: 'numeric' })}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="text-ui text-text-muted">
                      {user.last_sign_in_at
                        ? formatDateTimeInLondon(user.last_sign_in_at, {
                            day: 'numeric',
                            month: 'short',
                            year: 'numeric',
                            hour: 'numeric',
                            minute: '2-digit',
                            hour12: true,
                          })
                        : 'Never'}
                    </span>
                  </TableCell>
                  <TableCell>
                    {canManageRoles && (
                      <RowActions
                        actions={[
                          {
                            key: 'manage-roles',
                            label: 'Manage Roles',
                            icon: <Icon name="edit" size={16} />,
                            onSelect: () => handleManageRoles(user),
                          },
                        ]}
                      />
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {canManageRoles && selectedUser && (
        <UserRolesModal
          isOpen={isRolesModalOpen}
          onClose={() => {
            setIsRolesModalOpen(false)
            setSelectedUser(null)
          }}
          user={selectedUser}
          allRoles={roles}
          canManageRoles={canManageRoles}
        />
      )}
    </>
  )
}
