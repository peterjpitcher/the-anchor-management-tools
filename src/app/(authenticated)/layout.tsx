import { getUserPermissions } from '@/app/actions/rbac';
import { getCurrentUser } from '@/lib/supabase/current-user';
import { createAdminClient } from '@/lib/supabase/admin';
import { PermissionService } from '@/services/permission';
import { redirect } from 'next/navigation';
import AuthenticatedLayout from './AuthenticatedLayout';
import { PermissionsUnavailable } from '@/components/features/shared/PermissionsUnavailable';

export const dynamic = 'force-dynamic';

const PORTAL_ONLY_ROLES = new Set(['portal_shift_manager']);

// Role names ordered most-privileged first; used to pick the label to display.
const ROLE_PRIORITY = ['super_admin', 'manager', 'staff'] as const;

const ROLE_LABELS: Record<string, string> = {
  super_admin: 'Super Admin',
  manager: 'Manager',
  staff: 'Staff',
};

type UserRoleRow = {
  roles: { name: string | null } | { name: string | null }[] | null;
};

function roleNameFromRow(row: UserRoleRow): string | null {
  if (Array.isArray(row.roles)) return row.roles[0]?.name ?? null;
  return row.roles?.name ?? null;
}

// Derive a display label from the user's role names, using the highest-privilege role.
// Falls back to a neutral label (never "Manager") when no known role is present.
function roleLabelFromNames(roleNames: string[]): string {
  for (const role of ROLE_PRIORITY) {
    if (roleNames.includes(role)) return ROLE_LABELS[role];
  }
  // Unknown custom role: prettify its name; otherwise default to "Staff".
  const firstRole = roleNames[0];
  if (firstRole) {
    return firstRole
      .split('_')
      .map(part => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }
  return 'Staff';
}

export default async function Layout({ children }: { children: React.ReactNode }) {
  // Guard: ensure user is authenticated before any permissions check.
  // (The proxy, then called middleware, was temporarily disabled due to Vercel incident — restored at layout level.)
  const { user: authUser } = await getCurrentUser();
  if (!authUser) {
    redirect('/auth/login');
  }

  // Permissions and role names do not depend on each other, so look them up together.
  // Role names resolve the shell's real role label (not a hardcoded "Manager"). They are cached
  // for 60 s under the permissions-<userId> tag, so a role change clears them. A failed role
  // lookup shows the neutral label, as the direct read did; it is caught here rather than inside
  // the cached function, so the failure is never cached.
  const [permissionsResult, roleNames] = await Promise.all([
    getUserPermissions(),
    PermissionService.getRoleNames(authUser.id).catch((): string[] => []),
  ]);

  const initialPermissions = permissionsResult.success && permissionsResult.data
    ? permissionsResult.data
    : [];

  const userRoleLabel = roleLabelFromNames(roleNames);
  // Read from the role rows themselves, not from the display label, so renaming a
  // label can never quietly hand out or withhold a super-admin-only nav item.
  const isSuperAdmin = roleNames.includes('super_admin');

  // Staff portal employees have no management permissions — redirect them before rendering anything.
  if (permissionsResult.success && initialPermissions.length === 0) {
    redirect('/portal/shifts');
  }

  // Fallback: if the permissions RPC failed, check user_roles directly.
  // This guards against RPC errors allowing portal employees through.
  if (!permissionsResult.success) {
    const user = authUser;
    if (user) {
      const admin = createAdminClient();
      const { data: roles, error: rolesError } = await admin
        .from('user_roles')
        .select('roles(name)')
        .eq('user_id', user.id)
        .returns<UserRoleRow[]>();

      // Both lookups failed: a connection problem, not a portal-only login. Show a retry screen
      // instead of sending a manager to the staff portal (BK-095). Nothing is granted.
      if (rolesError) {
        return (
          <AuthenticatedLayout initialPermissions={[]} userRoleLabel={userRoleLabel} isSuperAdmin={false}>
            <PermissionsUnavailable />
          </AuthenticatedLayout>
        );
      }

      const roleNames = (roles ?? [])
        .map(roleNameFromRow)
        .filter((roleName): roleName is string => Boolean(roleName));

      if (roleNames.length === 0 || roleNames.every(roleName => PORTAL_ONLY_ROLES.has(roleName))) {
        redirect('/portal/shifts');
      }
    }
  }

  return (
    <AuthenticatedLayout
      initialPermissions={initialPermissions}
      userRoleLabel={userRoleLabel}
      isSuperAdmin={isSuperAdmin}
    >
      {children}
    </AuthenticatedLayout>
  );
}
