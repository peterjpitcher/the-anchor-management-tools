import { unstable_cache, revalidateTag } from 'next/cache';
import { permissionIsReadOnly } from '@/lib/handover/readOnly';
import { isScreenRender } from '@/lib/handover/screenRender';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { z } from 'zod';
import type { User as SupabaseUser } from '@supabase/supabase-js';
import type { Role, Permission, UserPermission, ModuleName, ActionType, UserSummaryWithRoles } from '@/types/rbac';
import { logAuditEvent } from '@/app/actions/audit'; // Audit logging will be in action, but helper types needed

// Role validation schemas
export const roleSchema = z.object({
  name: z.string()
    .min(1, 'Role name is required')
    .max(50, 'Role name too long')
    .regex(/^[a-zA-Z0-9_\s-]+$/, 'Role name can only contain letters, numbers, spaces, hyphens and underscores'),
  description: z.string()
    .max(500, 'Description too long')
    .optional()
});

type BaseUserSummary = Omit<UserSummaryWithRoles, 'roles'>;

function normalizeRequiredTimestamp(value: unknown): string {
  if (typeof value === 'string' && value) {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'number') {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function normalizeOptionalTimestamp(value: unknown): string | null {
  if (!value) {
    return null;
  }

  if (typeof value === 'string' && value) {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === 'number') {
    return new Date(value).toISOString();
  }

  return null;
}

function normalizeUserRecord(record: unknown): BaseUserSummary | null {
  if (!record || typeof record !== 'object') {
    return null;
  }

  const candidate = record as Record<string, any>;
  if (!candidate.id) {
    return null;
  }

  return {
    id: String(candidate.id),
    email:
      typeof candidate.email === 'string' || candidate.email === null
        ? candidate.email
        : candidate.email
          ? String(candidate.email)
          : null,
    created_at: normalizeRequiredTimestamp(candidate.created_at),
    last_sign_in_at: normalizeOptionalTimestamp(candidate.last_sign_in_at) ?? undefined,
  };
}

function isUserSummary(record: BaseUserSummary | null): record is BaseUserSummary {
  return record !== null;
}

function normalizeJoinedRole(record: unknown): Role | null {
  const candidate = record as { roles?: Role | Role[] | null } | null;
  const role = Array.isArray(candidate?.roles) ? candidate?.roles[0] : candidate?.roles;

  if (!role?.id || !role.name) {
    return null;
  }

  return {
    id: String(role.id),
    name: String(role.name),
    description: role.description ?? null,
    is_system: Boolean(role.is_system),
    created_at: normalizeRequiredTimestamp(role.created_at),
    updated_at: normalizeRequiredTimestamp(role.updated_at),
  };
}

async function attachRolesToUsers(
  admin: ReturnType<typeof createAdminClient>,
  users: BaseUserSummary[]
): Promise<UserSummaryWithRoles[]> {
  if (users.length === 0) {
    return [];
  }

  const userIds = users.map((user) => user.id);
  const { data, error } = await admin
    .from('user_roles')
    .select('user_id, roles(id, name, description, is_system, created_at, updated_at)')
    .in('user_id', userIds);

  if (error) {
    console.error('Error fetching roles for users:', error);
    throw new Error('Failed to fetch user roles');
  }

  const rolesByUser = new Map<string, Role[]>();
  for (const row of data || []) {
    const userId = typeof row.user_id === 'string' ? row.user_id : null;
    const role = normalizeJoinedRole(row);
    if (!userId || !role) continue;

    const roles = rolesByUser.get(userId) ?? [];
    roles.push(role);
    rolesByUser.set(userId, roles);
  }

  return users.map((user) => ({
    ...user,
    roles: rolesByUser.get(user.id) ?? [],
  }));
}

function revalidateUserPermissionTags(userIds: Array<string | null | undefined>) {
  for (const userId of new Set(userIds.filter((id): id is string => Boolean(id)))) {
    revalidateTag(`permissions-${userId}`, { expire: 0 });
  }
}

/**
 * The permission lookup itself failed (a network blip or a database hiccup), so we do not know
 * what the user may do. Distinct from a real "no": a page can say "connection problem" and retry
 * instead of sending staff to Access Denied (BK-095). Thrown from inside the cached fetch, so the
 * failure is never cached and the next request asks again.
 */
export class PermissionsUnavailableError extends Error {
  constructor(message = 'Could not check permissions') {
    super(message);
    this.name = 'PermissionsUnavailableError';
  }
}

/** allowed and denied are real answers; unavailable means the lookup failed and must be retried. */
export type PermissionCheckStatus = 'allowed' | 'denied' | 'unavailable';

type RpcResult<T> = { data: T | null; error: unknown };

/** Calls the RPC, retries once on an error, and throws PermissionsUnavailableError if both fail. */
async function rpcWithOneRetry<T>(label: string, call: () => PromiseLike<RpcResult<T>>): Promise<T | null> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const { data, error } = await call();
      if (!error) return data;
      lastError = error;
    } catch (error) {
      lastError = error;
    }
  }
  console.error(`Error fetching cached ${label} (after one retry):`, lastError);
  throw new PermissionsUnavailableError();
}

// Cache all permissions for a user for 60 seconds.
// A single call to get_user_permissions is reused across all checkUserPermission calls
// within the same cache window, reducing N DB round-trips to 1.
// A failed lookup throws rather than returning [], so an empty list is never cached (BK-095).
const getCachedUserPermissions = (userId: string) =>
  unstable_cache(
    async (): Promise<UserPermission[]> => {
      const admin = createAdminClient();
      const data = await rpcWithOneRetry('user permissions', () =>
        admin.rpc('get_user_permissions', { p_user_id: userId })
      );
      return (data as UserPermission[] | null) ?? [];
    },
    ['user-permissions', userId],
    { revalidate: 60, tags: [`permissions-${userId}`] }
  )();

// Cache whether a user holds the super_admin role for 60 seconds, sharing the
// same cache tag as permissions so it is busted on any role change.
// A failed lookup throws rather than caching false (BK-095).
const getCachedIsSuperAdmin = (userId: string) =>
  unstable_cache(
    async (): Promise<boolean> => {
      const admin = createAdminClient();
      const data = await rpcWithOneRetry('user roles', () =>
        admin.rpc('get_user_roles', { p_user_id: userId })
      );
      return ((data as Array<{ role_name?: string }> | null) ?? []).some(
        (row) => row.role_name === 'super_admin'
      );
    },
    ['user-is-super-admin', userId],
    { revalidate: 60, tags: [`permissions-${userId}`] }
  )();

// Cache the names of the user's roles for 60 seconds, for the shell's role label and the
// super-admin-only nav items. Same RPC, window and tag as getCachedIsSuperAdmin, so a role change
// clears it. A failed lookup throws rather than caching an empty list (BK-095).
const getCachedRoleNames = (userId: string) =>
  unstable_cache(
    async (): Promise<string[]> => {
      const admin = createAdminClient();
      const data = await rpcWithOneRetry('user role names', () =>
        admin.rpc('get_user_roles', { p_user_id: userId })
      );
      return ((data as Array<{ role_name?: string | null }> | null) ?? [])
        .map((row) => row.role_name)
        .filter((roleName): roleName is string => Boolean(roleName));
    },
    ['user-role-names', userId],
    { revalidate: 60, tags: [`permissions-${userId}`] }
  )();

export class PermissionService {
  /** The user's role names (cached 60 s). Throws PermissionsUnavailableError when the lookup fails. */
  static async getRoleNames(userId: string): Promise<string[]> {
    return getCachedRoleNames(userId);
  }

  /**
   * Whether the user holds the super_admin role (cached 60 s, cleared by the same tag as the
   * permission list on any role change). Same rule as the SQL `is_super_admin` function the RLS
   * policies use. Throws PermissionsUnavailableError when the lookup fails, so a failed read is
   * never cached as false and callers must treat a throw as a refusal.
   */
  static async isSuperAdmin(userId: string): Promise<boolean> {
    return getCachedIsSuperAdmin(userId);
  }

  /**
   * Answers allowed, denied or unavailable. Unavailable is only ever returned when a lookup
   * failed; it never grants anything, so callers that treat it as "no" still fail closed.
   */
  static async getPermissionStatus(
    moduleName: ModuleName,
    action: ActionType,
    userId: string
  ): Promise<PermissionCheckStatus> {
    // A module that has moved to the new app is read only for everyone, super admins included
    // (SW-12). Screens still render; the change itself is what gets refused.
    if (permissionIsReadOnly(moduleName, action) && !(await isScreenRender())) {
      return 'denied';
    }

    // super_admin is granted every permission. This short-circuit guarantees
    // full access even if no explicit permission rows are assigned to the role.
    let superAdminUnknown = false;
    try {
      if (await getCachedIsSuperAdmin(userId)) {
        return 'allowed';
      }
    } catch {
      superAdminUnknown = true;
    }

    let permissions: UserPermission[];
    try {
      // Use the cached permissions fetch so multiple permission checks within the
      // same request window only make one DB call.
      permissions = await getCachedUserPermissions(userId);
    } catch {
      return 'unavailable';
    }

    if (permissions.some((p) => p.module_name === moduleName && p.action === action)) {
      return 'allowed';
    }
    return superAdminUnknown ? 'unavailable' : 'denied';
  }

  static async checkUserPermission(
    moduleName: ModuleName,
    action: ActionType,
    userId: string
  ): Promise<boolean> {
    // Fails closed: an unavailable lookup answers no for this request only, and is not cached.
    return (await this.getPermissionStatus(moduleName, action, userId)) === 'allowed';
  }

  /** Throws PermissionsUnavailableError when the lookup fails; callers already handle a throw. */
  static async getUserPermissions(userId: string) {
    // Delegate to the cached fetch so callers also benefit from caching.
    return getCachedUserPermissions(userId);
  }

  static async getUserRoles(targetUserId: string, checkUserManagementPermission: boolean, actingUserId?: string) {
    const admin = createAdminClient();

    if (checkUserManagementPermission && actingUserId && targetUserId !== actingUserId) {
      // If a user is trying to get roles for another user, verify permission
      const hasPermission = await this.checkUserPermission('users', 'manage_roles', actingUserId);
      if (!hasPermission) {
        throw new Error('Insufficient permissions to manage user roles');
      }
    }

    const { data, error } = await admin
      .from('user_roles')
      .select('role_id')
      .eq('user_id', targetUserId);

    if (error) {
      console.error('Error fetching user roles for target user:', error);
      throw new Error('Failed to fetch roles');
    }

    return data || [];
  }
  
  static async getAllRoles() {
    const admin = createAdminClient();
    const { data, error } = await admin.from('roles').select('*').order('name');

    if (error) {
      console.error('Error fetching roles:', error);
      throw new Error('Failed to fetch roles');
    }
    return (data || []) as Role[];
  }

  static async getAllPermissions() {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from('permissions')
      .select('*')
      .order('module_name, action');

    if (error) {
      console.error('Error fetching permissions:', error);
      throw new Error('Failed to fetch permissions');
    }
    return (data || []) as Permission[];
  }

  static async getRolePermissions(roleId: string) {
    const admin = createAdminClient();

    const { data, error } = await admin
      .from('role_permissions')
      .select('*, permissions(*)')
      .eq('role_id', roleId);

    if (error) {
      console.error('Error fetching role permissions:', error);
      throw new Error('Failed to fetch role permissions');
    }
    return data || [];
  }

  static async createRole(name: string, description?: string | null) {
    const admin = createAdminClient();

    const { data, error } = await admin
      .from('roles')
      .insert([{ name, description: description ?? null }])
      .select()
      .single();

    if (error) {
      console.error('Error creating role:', error);
      throw new Error('Failed to create role');
    }
    return data;
  }

  static async updateRole(roleId: string, name: string, description?: string | null) {
    const admin = createAdminClient();

    const { data: existing, error: fetchError } = await admin
      .from('roles')
      .select('*')
      .eq('id', roleId)
      .maybeSingle();

    if (fetchError || !existing) {
      throw new Error('Role not found');
    }

    if (existing.is_system) {
      throw new Error('System roles cannot be modified');
    }

    const { data: updated, error } = await admin
      .from('roles')
      .update({ name, description: description ?? null })
      .eq('id', roleId)
      .select()
      .maybeSingle();

    if (error) {
      console.error('Error updating role:', error);
      throw new Error('Failed to update role');
    }
    if (!updated) {
      throw new Error('Role not found');
    }
    return { updated, existing };
  }

  static async deleteRole(roleId: string) {
    const admin = createAdminClient();

    const { data: existing, error: fetchError } = await admin
      .from('roles')
      .select('*')
      .eq('id', roleId)
      .maybeSingle();

    if (fetchError || !existing) {
      throw new Error('Role not found');
    }

    if (existing.is_system) {
      throw new Error('System roles cannot be deleted');
    }

    const { data: assignedUsers, error: assignedUsersError } = await admin
      .from('user_roles')
      .select('user_id')
      .eq('role_id', roleId);

    if (assignedUsersError) {
      console.error('Error loading assigned users before role delete:', assignedUsersError);
      throw new Error('Failed to load assigned users');
    }

    const { data: deletedRole, error } = await admin
      .from('roles')
      .delete()
      .eq('id', roleId)
      .select('*')
      .maybeSingle();

    if (error) {
      console.error('Error deleting role:', error);
      throw new Error('Failed to delete role');
    }
    if (!deletedRole) {
      throw new Error('Role not found');
    }
    revalidateUserPermissionTags((assignedUsers || []).map((row: any) => row.user_id));
    return existing;
  }

  static async assignPermissionsToRole(roleId: string, permissionIds: string[]) {
    const admin = createAdminClient();

    // Prevent modification of system roles (matches guards in updateRole/deleteRole)
    const { data: role, error: roleFetchError } = await admin
      .from('roles')
      .select('is_system')
      .eq('id', roleId)
      .maybeSingle();

    if (roleFetchError || !role) {
      throw new Error('Role not found');
    }

    if (role.is_system) {
      throw new Error('System role permissions cannot be modified');
    }

    const dedupedPermissionIds = Array.from(new Set(permissionIds));

    const { data: existing, error: existingError } = await admin
      .from('role_permissions')
      .select('permission_id')
      .eq('role_id', roleId);

    if (existingError) {
      console.error('Error loading existing role permissions:', existingError);
      throw new Error('Failed to load existing permissions');
    }

    const { data: assignedUsers, error: assignedUsersError } = await admin
      .from('user_roles')
      .select('user_id')
      .eq('role_id', roleId);

    if (assignedUsersError) {
      console.error('Error loading assigned users before role permission update:', assignedUsersError);
      throw new Error('Failed to load assigned users');
    }

    // Replace the full permission set atomically. The RPC deletes existing rows
    // and inserts the new set inside one transactional function body, so a
    // partial failure can never leave permissions half-applied.
    const { error: replaceError } = await admin.rpc('replace_role_permissions', {
      p_role_id: roleId,
      p_permission_ids: dedupedPermissionIds
    });

    if (replaceError) {
      console.error('Error replacing role permissions:', replaceError);
      throw new Error('Failed to update permissions');
    }

    revalidateUserPermissionTags((assignedUsers || []).map((row: any) => row.user_id));
    return { oldPermissions: existing || [], newPermissions: dedupedPermissionIds };
  }

  static async assignRolesToUser(userId: string, roleIds: string[], assignedByUserId: string) {
    const admin = createAdminClient();
    const dedupedRoleIds = Array.from(new Set(roleIds));

    const { data: existing, error: existingError } = await admin
      .from('user_roles')
      .select('role_id')
      .eq('user_id', userId);

    if (existingError) {
      console.error('Error loading existing user roles:', existingError);
      throw new Error('Failed to load existing roles');
    }

    // Replace the full role set atomically. The RPC deletes existing rows and
    // inserts the new set inside one transactional function body, so a partial
    // failure can never leave the user's roles half-applied.
    const { error: replaceError } = await admin.rpc('replace_user_roles', {
      p_user_id: userId,
      p_role_ids: dedupedRoleIds,
      p_assigned_by: assignedByUserId
    });

    if (replaceError) {
      console.error('Error replacing user roles:', replaceError);
      throw new Error('Failed to update user roles');
    }

    // Bust the cached permissions for the affected user so the next check
    // reflects the new role assignment immediately.
    revalidateTag(`permissions-${userId}`, { expire: 0 });
    return { oldRoles: existing || [], newRoles: dedupedRoleIds };
  }

  static async getAllUsers(actingUser: SupabaseUser): Promise<UserSummaryWithRoles[]> {
    const admin = createAdminClient();

    try {
      const { data: rpcData, error: rpcError } = await admin.rpc('get_users_for_admin');
      if (rpcError) {
        console.warn('RPC get_users_for_admin failed, falling back to view:', rpcError);
      }

      if (Array.isArray(rpcData)) {
        const normalizedRpc = rpcData.map(normalizeUserRecord).filter(isUserSummary);
        if (normalizedRpc.length > 0) {
          return attachRolesToUsers(admin, normalizedRpc);
        }
      }

      const { data: viewData, error: viewError } = await admin
        .from('admin_users_view')
        .select('id, email, created_at, last_sign_in_at')
        .order('created_at', { ascending: false });

      if (viewError) {
        console.warn('admin_users_view query failed, falling back to auth.admin.listUsers:', viewError);
      } else if (Array.isArray(viewData)) {
        const normalizedView = viewData.map(normalizeUserRecord).filter(isUserSummary);
        if (normalizedView.length > 0) {
          return attachRolesToUsers(admin, normalizedView);
        }
      }

      const { data: authData, error: authError } = await admin.auth.admin.listUsers();
      if (authError) {
        console.error('Auth admin listUsers failed:', authError);
        const fallbackUser = normalizeUserRecord(actingUser);
        if (fallbackUser) {
          return attachRolesToUsers(admin, [fallbackUser]);
        }
        throw new Error('Unable to fetch users. Please run the user access migration.');
      }

      if (!authData || !Array.isArray(authData.users)) {
        console.error('Auth admin listUsers returned no data.');
        const fallbackUser = normalizeUserRecord(actingUser);
        if (fallbackUser) {
          return attachRolesToUsers(admin, [fallbackUser]);
        }
        throw new Error('Failed to fetch users');
      }

      const normalizedAuth = authData.users.map(normalizeUserRecord).filter(isUserSummary);

      normalizedAuth.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

      return attachRolesToUsers(admin, normalizedAuth);
    } catch (error) {
      console.error('Error fetching users:', error);
      throw new Error('Failed to fetch users');
    }
  }
}
