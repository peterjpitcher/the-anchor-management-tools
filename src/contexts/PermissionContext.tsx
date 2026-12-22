'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { getUserPermissions } from '@/app/actions/rbac';
import type { UserPermission, ModuleName, ActionType } from '@/types/rbac';

interface PermissionContextType {
  permissions: UserPermission[];
  loading: boolean;
  /** Super admins hold every permission, with or without permission rows (same rule as the server). */
  isSuperAdmin: boolean;
  hasPermission: (module: ModuleName, action: ActionType) => boolean;
  refreshPermissions: () => Promise<void>;
}

const PermissionContext = createContext<PermissionContextType | undefined>(undefined);

export function PermissionProvider({
  children,
  initialPermissions,
  isSuperAdmin = false,
}: {
  children: React.ReactNode;
  initialPermissions?: UserPermission[];
  /** Resolved by the server layout. Only widens what the UI shows; every server check still runs. */
  isSuperAdmin?: boolean;
}) {
  const [permissions, setPermissions] = useState<UserPermission[]>(initialPermissions || []);
  const [loading, setLoading] = useState(!initialPermissions);

  const fetchPermissions = useCallback(async () => {
    try {
      const result = await getUserPermissions();
      if (result.success && result.data) {
        setPermissions(result.data);
      }
    } catch (error) {
      console.error('Error fetching permissions:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialPermissions) {
      void fetchPermissions();
    }
  }, [initialPermissions, fetchPermissions]);

  const permissionKeys = useMemo(
    () => new Set(permissions.map((p) => `${p.module_name}:${p.action}`)),
    [permissions]
  );

  const hasPermission = useCallback(
    (module: ModuleName, action: ActionType) => isSuperAdmin || permissionKeys.has(`${module}:${action}`),
    [isSuperAdmin, permissionKeys]
  );

  const refreshPermissions = useCallback(async () => {
    setLoading(true);
    await fetchPermissions();
  }, [fetchPermissions]);

  const value = useMemo(
    () => ({ permissions, loading, isSuperAdmin, hasPermission, refreshPermissions }),
    [permissions, loading, isSuperAdmin, hasPermission, refreshPermissions]
  );

  return <PermissionContext.Provider value={value}>{children}</PermissionContext.Provider>;
}

export function usePermissions() {
  const context = useContext(PermissionContext);
  if (context === undefined) {
    throw new Error('usePermissions must be used within a PermissionProvider');
  }
  return context;
}
