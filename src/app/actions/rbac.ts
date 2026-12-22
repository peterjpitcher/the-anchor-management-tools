'use server';

import { getCurrentUser } from '@/lib/supabase/current-user';
import { createAdminClient } from '@/lib/supabase/admin'; // Still needed for requirePermission helper
import { revalidatePath } from 'next/cache';
import { z } from 'zod'; // Zod still needed for form validation that's outside roleSchema
import type { User as SupabaseUser } from '@supabase/supabase-js';
import type { Role, Permission, UserPermission, ModuleName, ActionType } from '@/types/rbac';
import { logAuditEvent } from './audit';
import { PermissionService, roleSchema } from '@/services/permission'; // Import service and schema
import type { PermissionCheckStatus } from '@/services/permission';

type PermissionCheckResult =
  | { error: string }
  | { user: SupabaseUser; admin: ReturnType<typeof createAdminClient> }; // Keep admin client for now, may be refactored away

type UserSummary = Pick<SupabaseUser, 'id' | 'email' | 'created_at' | 'last_sign_in_at'>; // For getAllUsers result

// This helper is kept in the action as it authenticates the user and then uses the service to check permissions.
async function requirePermission(moduleName: ModuleName, action: ActionType): Promise<PermissionCheckResult> {
  const { user } = await getCurrentUser();

  if (!user) {
    return { error: 'Not authenticated' };
  }

  const admin = createAdminClient(); // Still needed to pass to some service calls or for admin context

  const hasPermission = await PermissionService.checkUserPermission(moduleName, action, user.id);

  if (!hasPermission) {
    return { error: 'Insufficient permissions' };
  }

  return { user, admin };
}

/**
 * The user id a permission check may use. These are exported server actions, so the browser can
 * call them with any userId. When there is a signed-in user, only their own id is honoured: a
 * different id is ignored and the session user is checked instead. With no session (a cron or an
 * API-key route calling server-side with the id it resolved itself) the given id is used as before;
 * the answer is only ever a yes or no and grants nothing.
 */
async function resolveCheckedUserId(userId: string): Promise<string> {
  const { user } = await getCurrentUser();
  if (user && user.id !== userId) {
    return user.id;
  }
  return userId;
}

export async function getUserPermissions(userId?: string) {
  try {
    const { user } = await getCurrentUser();
    if (!user) return { error: 'Not authenticated' };
    
    const targetUserId = userId || user.id;

    if (targetUserId !== user.id) {
      const canManageUsers = await PermissionService.checkUserPermission('users', 'manage_roles', user.id);
      if (!canManageUsers) {
        return { error: 'Insufficient permissions to view other user permissions' };
      }
    }
    
    const permissions = await PermissionService.getUserPermissions(targetUserId);
    return { success: true, data: permissions as UserPermission[] };
  } catch (error: unknown) {
    console.error('Error fetching user permissions:', error);
    return { error: error instanceof Error ? error.message : 'Failed to fetch permissions' };
  }
}

/**
 * Like checkUserPermission, but tells a failed lookup ('unavailable') apart from a real 'denied',
 * so a page can show "Connection problem, retrying" instead of Access Denied (BK-095).
 */
export async function getPermissionStatus(
  moduleName: ModuleName,
  action: ActionType,
  userId?: string
): Promise<PermissionCheckStatus> {
  if (userId) {
    return PermissionService.getPermissionStatus(moduleName, action, await resolveCheckedUserId(userId));
  }

  const { user, error } = await getCurrentUser();
  if (!user) {
    // A failed auth call is not a real "no" either; the layout has already checked the session.
    return error && !isAuthSessionMissing(error) ? 'unavailable' : 'denied';
  }

  return PermissionService.getPermissionStatus(moduleName, action, user.id);
}

function isAuthSessionMissing(error: { name?: string; status?: number }): boolean {
  return error.name === 'AuthSessionMissingError' || error.status === 401 || error.status === 403;
}

export async function checkUserPermission(
  moduleName: ModuleName,
  action: ActionType,
  userId?: string
): Promise<boolean> {
  // getCurrentUser is cached per server render, so a caller that has already resolved the user
  // usually pays nothing extra here; a client-supplied id for someone else is never honoured.
  if (userId) {
    return await PermissionService.checkUserPermission(moduleName, action, await resolveCheckedUserId(userId));
  }

  const { user } = await getCurrentUser();
  if (!user) return false;

  return await PermissionService.checkUserPermission(moduleName, action, user.id);
}

export async function getCurrentUserModuleActions(moduleName: ModuleName) {
  try {
    const { user } = await getCurrentUser();
    if (!user) {
      return { error: 'Not authenticated' as const };
    }

    const permissions = await PermissionService.getUserPermissions(user.id);

    const actions = (permissions || [])
      .filter((permission) => permission.module_name === moduleName)
      .map((permission) => permission.action);

    const uniqueActions = Array.from(new Set(actions));

    return { success: true as const, actions: uniqueActions };
  } catch (error: unknown) {
    console.error('Error fetching module permissions:', error);
    return { error: error instanceof Error ? error.message : 'Failed to fetch permissions' };
  }
}

export async function getUserRoles(userId?: string) {
  try {
    const { user } = await getCurrentUser();
    if (!user) {
      return { error: 'Not authenticated' };
    }

    const targetUserId = userId || user.id;
    const checkUserManagementPermission = (targetUserId !== user.id);

    const roles = await PermissionService.getUserRoles(targetUserId, checkUserManagementPermission, user.id);
    return { success: true, data: roles || [] };
  } catch (error: unknown) {
    console.error('Error fetching user roles:', error);
    return { error: error instanceof Error ? error.message : 'Failed to fetch roles' };
  }
}

export async function getAllRoles() {
  try {
    const permission = await requirePermission('roles', 'view');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const roles = await PermissionService.getAllRoles();
    return { success: true, data: roles };
  } catch (error: unknown) {
    console.error('Error fetching roles:', error);
    return { error: error instanceof Error ? error.message : 'Failed to fetch roles' };
  }
}

export async function getAllPermissions() {
  try {
    const permission = await requirePermission('roles', 'view');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const permissions = await PermissionService.getAllPermissions();
    return { success: true, data: permissions };
  } catch (error: unknown) {
    console.error('Error fetching permissions:', error);
    return { error: error instanceof Error ? error.message : 'Failed to fetch permissions' };
  }
}

export async function getRolePermissions(roleId: string) {
  try {
    const permission = await requirePermission('roles', 'view');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const rolePermissions = await PermissionService.getRolePermissions(roleId);
    return { success: true, data: rolePermissions || [] };
  } catch (error: unknown) {
    console.error('Error fetching role permissions:', error);
    return { error: error instanceof Error ? error.message : 'Failed to fetch role permissions' };
  }
}

export async function createRole(prevState: unknown, formData: FormData) {
  try {
    if (!formData) {
      return { error: 'No form data provided' };
    }

    const permission = await requirePermission('roles', 'manage');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const { user } = permission;

    const rawData = {
      name: formData.get('name') as string,
      description: formData.get('description') as string || undefined
    };

    const validationResult = roleSchema.safeParse(rawData);
    if (!validationResult.success) {
      return { error: validationResult.error.errors[0].message };
    }

    const { name, description } = validationResult.data;

    const newRole = await PermissionService.createRole(name, description);

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'create',
      resource_type: 'role',
      resource_id: newRole.id,
      operation_status: 'success',
      new_values: {
        name: newRole.name,
        description: newRole.description,
      },
    });

    revalidatePath('/roles');
    return { success: true, data: newRole };
  } catch (error: unknown) {
    console.error('Error creating role:', error);
    return { error: error instanceof Error ? error.message : 'Failed to create role' };
  }
}

export async function updateRole(prevState: unknown, formData: FormData) {
  try {
    const permission = await requirePermission('roles', 'manage');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const { user } = permission;

    const roleId = formData.get('roleId') as string;
    
    if (!roleId) {
      return { error: 'Role ID is required' };
    }

    const rawData = {
      name: formData.get('name') as string,
      description: formData.get('description') as string || undefined
    };

    const validationResult = roleSchema.safeParse(rawData);
    if (!validationResult.success) {
      return { error: validationResult.error.errors[0].message };
    }

    const { name, description } = validationResult.data;

    const { updated, existing } = await PermissionService.updateRole(roleId, name, description);

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'role',
      resource_id: roleId,
      operation_status: 'success',
      old_values: {
        name: existing.name,
        description: existing.description,
      },
      new_values: {
        name: updated?.name,
        description: updated?.description,
      },
    });

    revalidatePath('/roles');
    return { success: true };
  } catch (error: unknown) {
    console.error('Error updating role:', error);
    return { error: error instanceof Error ? error.message : 'Failed to update role' };
  }
}

export async function deleteRole(roleId: string) {
  try {
    const permission = await requirePermission('roles', 'manage');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const { user } = permission;

    const deletedRole = await PermissionService.deleteRole(roleId);

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'delete',
      resource_type: 'role',
      resource_id: roleId,
      operation_status: 'success',
      old_values: {
        name: deletedRole.name,
        description: deletedRole.description,
      },
    });

    revalidatePath('/roles');
    return { success: true };
  } catch (error: unknown) {
    console.error('Error deleting role:', error);
    return { error: error instanceof Error ? error.message : 'Failed to delete role' };
  }
}

export async function assignPermissionsToRole(roleId: string, permissionIds: string[]) {
  try {
    const permission = await requirePermission('roles', 'manage');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const { user } = permission;
    const dedupedPermissionIds = Array.from(new Set(permissionIds));
    const [allPermissions, currentRolePermissions] = await Promise.all([
      PermissionService.getAllPermissions(),
      PermissionService.getRolePermissions(roleId),
    ]);
    const permissionRowsById = new Map(allPermissions.map((item) => [item.id, item]));
    const currentPermissionIds = new Set(
      (currentRolePermissions as Array<{ permission_id?: string | null }>)
        .map((row) => row.permission_id)
        .filter((id): id is string => Boolean(id))
    );

    if (dedupedPermissionIds.some((permissionId) => !permissionRowsById.has(permissionId))) {
      return { error: 'Unknown permission' };
    }

    // Only permissions being added need the caller to hold them; keeping or removing what the
    // role already has does not. Super admins hold everything (same rule as getPermissionStatus).
    const addedPermissionIds = dedupedPermissionIds.filter((permissionId) => !currentPermissionIds.has(permissionId));
    if (addedPermissionIds.length > 0) {
      const statuses = await Promise.all(
        addedPermissionIds.map((permissionId) => {
          const row = permissionRowsById.get(permissionId)!;
          return PermissionService.getPermissionStatus(row.module_name as ModuleName, row.action as ActionType, user.id);
        })
      );
      if (statuses.includes('unavailable')) {
        return { error: 'Failed to verify permissions' };
      }
      if (statuses.some((status) => status !== 'allowed')) {
        return { error: 'You cannot grant permissions that you do not already hold' };
      }
    }

    const { oldPermissions, newPermissions } = await PermissionService.assignPermissionsToRole(roleId, dedupedPermissionIds);
    const permissionName = (permissionId: string) => {
      const row = permissionRowsById.get(permissionId);
      return row ? `${row.module_name}:${row.action}` : 'unknown';
    };
    const oldPermissionIds = oldPermissions.map((item: any) => item.permission_id).filter(Boolean);

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'role_permissions',
      resource_id: roleId,
      operation_status: 'success',
      old_values: {
        permissions: oldPermissionIds.map(permissionName),
      },
      new_values: {
        permissions: newPermissions.map(permissionName),
      },
    });
    
    revalidatePath('/roles');
    return { success: true };
  } catch (error: unknown) {
    console.error('Error assigning permissions:', error);
    return { error: error instanceof Error ? error.message : 'Failed to assign permissions' };
  }
}

function isSystemRole(role: Role | undefined): boolean {
  return Boolean(role && (role.is_system || role.name === 'super_admin'));
}

/**
 * The rules for changing someone's roles, beyond users:manage_roles:
 * - only a super admin may add or remove a system role (super_admin above all);
 * - nobody may remove their own super_admin role;
 * - the last super_admin cannot lose the role.
 * Returns an error to show, or null when the change may go ahead. A failed lookup refuses.
 */
async function checkRoleAssignmentAllowed({
  admin,
  actingUserId,
  targetUserId,
  requestedRoleIds,
  allRoles,
}: {
  admin: ReturnType<typeof createAdminClient>;
  actingUserId: string;
  targetUserId: string;
  requestedRoleIds: string[];
  allRoles: Role[];
}): Promise<{ error: string } | null> {
  const roleRowsById = new Map(allRoles.map((role) => [role.id, role]));
  if (requestedRoleIds.some((roleId) => !roleRowsById.has(roleId))) {
    return { error: 'Unknown role' };
  }

  const { data: existingRows, error: existingError } = await admin
    .from('user_roles')
    .select('role_id')
    .eq('user_id', targetUserId);
  if (existingError) {
    console.error('Error loading existing user roles:', existingError);
    return { error: 'Failed to load existing roles' };
  }

  const currentRoleIds = new Set(
    ((existingRows ?? []) as Array<{ role_id: string | null }>)
      .map((row) => row.role_id)
      .filter((id): id is string => Boolean(id))
  );
  const requested = new Set(requestedRoleIds);
  const added = requestedRoleIds.filter((roleId) => !currentRoleIds.has(roleId));
  const removed = Array.from(currentRoleIds).filter((roleId) => !requested.has(roleId));
  const changedSystemRoles = [...added, ...removed].filter((roleId) => isSystemRole(roleRowsById.get(roleId)));

  if (changedSystemRoles.length > 0) {
    let actingIsSuperAdmin: boolean;
    try {
      actingIsSuperAdmin = await PermissionService.isSuperAdmin(actingUserId);
    } catch {
      return { error: 'Failed to verify permissions' };
    }
    if (!actingIsSuperAdmin) {
      return { error: 'Only a super admin can add or remove system roles' };
    }
  }

  const superAdminRole = allRoles.find((role) => role.name === 'super_admin');
  if (superAdminRole && removed.includes(superAdminRole.id)) {
    if (targetUserId === actingUserId) {
      return { error: 'You cannot remove your own super admin role' };
    }

    const { count, error: countError } = await admin
      .from('user_roles')
      .select('user_id', { count: 'exact', head: true })
      .eq('role_id', superAdminRole.id);
    if (countError || typeof count !== 'number') {
      console.error('Error counting super admins:', countError);
      return { error: 'Failed to verify permissions' };
    }
    if (count <= 1) {
      return { error: 'You cannot remove the last super admin' };
    }
  }

  return null;
}

export async function assignRolesToUser(userId: string, roleIds: string[]): Promise<{ success?: boolean; error?: string }> {
  try {
    const permission = await requirePermission('users', 'manage_roles');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const { user, admin } = permission;

    const allRoles = await PermissionService.getAllRoles();
    const guard = await checkRoleAssignmentAllowed({
      admin,
      actingUserId: user.id,
      targetUserId: userId,
      requestedRoleIds: Array.from(new Set(roleIds)),
      allRoles,
    });
    if (guard) {
      return guard;
    }

    const { oldRoles, newRoles } = await PermissionService.assignRolesToUser(userId, roleIds, user.id);
    const roleRowsById = new Map(allRoles.map((role) => [role.id, role]));
    const roleName = (roleId: string) => roleRowsById.get(roleId)?.name ?? 'unknown';
    const oldRoleIds = oldRoles.map((record: any) => record.role_id).filter(Boolean);

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'user_roles',
      resource_id: userId,
      operation_status: 'success',
      old_values: {
        roles: oldRoleIds.map(roleName),
      },
      new_values: {
        roles: newRoles.map(roleName),
      },
    });
    
    revalidatePath('/users');
    return { success: true };
  } catch (error: unknown) {
    console.error('Error assigning roles:', error);
    return { error: error instanceof Error ? error.message : 'Failed to assign roles' };
  }
}

export async function getAllUsers() {
  try {
    const permission = await requirePermission('users', 'view');
    if ('error' in permission) {
      return { error: permission.error };
    }

    const { user: actingUser } = permission;
    const users = await PermissionService.getAllUsers(actingUser);

    return { success: true, data: users };
  } catch (error: unknown) {
    console.error('Error fetching users:', error);
    return { error: error instanceof Error ? error.message : 'Failed to fetch users' };
  }
}
