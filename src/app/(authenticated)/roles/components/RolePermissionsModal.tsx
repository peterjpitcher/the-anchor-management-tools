'use client';

import { useEffect, useState, useCallback } from 'react';
import { Role, Permission } from '@/types/rbac';
import { getRolePermissions, assignPermissionsToRole } from '@/app/actions/rbac';
import { useRouter } from 'next/navigation';
import { Alert, Button, Card, CardBody, CardHeader, Checkbox, Modal, PageLoading, toast } from '@/ds';

interface RolePermissionsModalProps {
  isOpen: boolean
  onClose: () => void
  role: Role
  allPermissions: Permission[]
  canManage: boolean
}

interface GroupedPermissions {
  [module: string]: Permission[];
}

/**
 * A module key as a Title Case card title ("private_bookings" to "Private Bookings"). The old
 * heading did this with CSS capitalize and replaced only the first underscore.
 */
function formatModuleName(module: string): string {
  return module
    .split('_')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

export default function RolePermissionsModal({
  isOpen,
  onClose,
  role,
  allPermissions,
  canManage,
}: RolePermissionsModalProps) {
  const [selectedPermissions, setSelectedPermissions] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const router = useRouter();

  const loadRolePermissions = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await getRolePermissions(role.id);
      if (result.success && result.data) {
        const permissionIds = result.data.map((rp: { permission_id: string }) => rp.permission_id);
        setSelectedPermissions(new Set(permissionIds));
      } else {
        // A refused or failed read comes back as { error }; saving an empty list would wipe the role.
        setLoadError(result.error || 'Could not load the permissions. Close this and try again.');
      }
    } catch {
      // Saving from an empty, unloaded list would wipe the role, so the save button is disabled.
      setLoadError('Could not load the permissions. Close this and try again.');
    } finally {
      setLoading(false);
    }
  }, [role.id]);

  useEffect(() => {
    if (isOpen) {
      loadRolePermissions();
    }
  }, [isOpen, loadRolePermissions]);

  const handleSave = async () => {
    if (!canManage || role.is_system) {
      toast.error('You do not have permission to update this role.');
      return;
    }

    setSaving(true);
    const result = await assignPermissionsToRole(role.id, Array.from(selectedPermissions));
    
    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success('Permissions updated successfully');
      router.refresh();
      onClose();
    }
    setSaving(false);
  };

  const togglePermission = (permissionId: string) => {
    if (!canManage || role.is_system) return;

    const newSelected = new Set(selectedPermissions);
    if (newSelected.has(permissionId)) {
      newSelected.delete(permissionId);
    } else {
      newSelected.add(permissionId);
    }
    setSelectedPermissions(newSelected);
  };

  const toggleModule = (modulePermissions: Permission[]) => {
    if (!canManage || role.is_system) return;

    const modulePermissionIds = modulePermissions.map(p => p.id);
    const allSelected = modulePermissionIds.every(id => selectedPermissions.has(id));
    
    const newSelected = new Set(selectedPermissions);
    if (allSelected) {
      modulePermissionIds.forEach(id => newSelected.delete(id));
    } else {
      modulePermissionIds.forEach(id => newSelected.add(id));
    }
    setSelectedPermissions(newSelected);
  };

  // Why the checkboxes are locked, under the title where it is read before the list.
  const readOnlyReason = role.is_system
    ? 'System roles cannot be modified'
    : !canManage
      ? 'You do not have permission to change role permissions'
      : undefined;

  // Group permissions by module
  const groupedPermissions = allPermissions.reduce<GroupedPermissions>((acc, permission) => {
    if (!acc[permission.module_name]) {
      acc[permission.module_name] = [];
    }
    acc[permission.module_name].push(permission);
    return acc;
  }, {});

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title={`Manage Permissions: ${role.name}`}
      description={readOnlyReason}
      width="lg"
      footer={
        <>
          <Button
            onClick={onClose}
            variant="secondary"
          >
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            variant="primary"
            disabled={saving || loading || !!loadError || role.is_system || !canManage}
            loading={saving}
          >
            Save Changes
          </Button>
        </>
      }
    >
      {loading ? (
        <PageLoading inline label="Loading permissions" />
      ) : loadError ? (
        <Alert tone="danger" title="Unable to load permissions">
          {loadError}
        </Alert>
      ) : (
        <div className="space-y-4">
          {Object.entries(groupedPermissions).map(([module, permissions]) => (
            <Card key={module}>
              <CardHeader
                title={formatModuleName(module)}
                action={
                  <Button
                    onClick={() => toggleModule(permissions)}
                    variant="link"
                    size="sm"
                    disabled={!canManage || role.is_system}
                  >
                    {permissions.every(p => selectedPermissions.has(p.id))
                      ? 'Deselect All'
                      : 'Select All'}
                  </Button>
                }
              />
              <CardBody className="space-y-2">
                {permissions.map((permission) => (
                  <Checkbox
                    key={permission.id}
                    checked={selectedPermissions.has(permission.id)}
                    onChange={() => togglePermission(permission.id)}
                    disabled={role.is_system || !canManage}
                    label={permission.description || permission.action}
                  />
                ))}
              </CardBody>
            </Card>
          ))}
        </div>
      )}
    </Modal>
  );
}
