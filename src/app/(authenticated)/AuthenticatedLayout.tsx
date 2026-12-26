'use client'

import { usePathname, useRouter } from 'next/navigation'
import React, { useState, useEffect, useMemo } from 'react'
import { useSupabase } from '@/components/providers/SupabaseProvider'
import { PermissionProvider } from '@/contexts/PermissionContext'
import { signOut as signOutAction } from '@/app/actions/auth'
import type { UserPermission } from '@/types/rbac'
import { usePermissions } from '@/contexts/PermissionContext'
import { isFohOnlyUser } from '@/lib/foh/user-mode'
import { AppShell } from '@/ds/shell'
import { ReadOnlyBanner } from '@/lib/handover/ReadOnlyBanner'
import type { HandoverShell } from '@/lib/handover/shell'

/** The signed-in user, as the server layout resolved it. */
export type ShellUser = {
  id: string
  email: string | null
  name: string
}

function AuthenticatedLayoutContent({
  children,
  user,
  fohEmployeeId,
  userRoleLabel,
  isSuperAdmin,
  handover,
}: {
  handover?: HandoverShell
  children: React.ReactNode
  user: ShellUser
  fohEmployeeId: string | null
  userRoleLabel: string
  isSuperAdmin: boolean
}) {
  const router = useRouter()
  const pathname = usePathname() ?? '/'
  const supabase = useSupabase()
  const { permissions, loading: permissionsLoading } = usePermissions()
  const [isSigningOut, setIsSigningOut] = useState(false)
  const fohOnlyMode = useMemo(() => {
    if (permissionsLoading) return false
    return isFohOnlyUser(permissions)
  }, [permissions, permissionsLoading])
  // FOH-only (chromeless kiosk) users may reach the FOH page, the checklists section and
  // the FOH voucher page. Both the redirect effect and the render gate below key off this,
  // so changing only one would strand them on a permanent "Redirecting" screen. Keep in
  // step with FOH_MODULES.
  const isFohPath =
    pathname.startsWith('/table-bookings/foh') ||
    pathname.startsWith('/checklists') ||
    pathname.startsWith('/vouchers/foh') ||
    // A booking's one-pager, which the shared FOH login may view on screen (owner decision D14).
    /^\/table-bookings\/[^/]+\/sheet\/?$/.test(pathname)

  // The server layout has already checked the session and passed the user in, so the page renders
  // straight away. This only notices a sign-out (in this tab or another) and leaves for sign-in.
  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        router.replace('/auth/login')
      }
    })

    return () => {
      subscription.unsubscribe()
    }
  }, [supabase, router])

  useEffect(() => {
    if (permissionsLoading || !fohOnlyMode) {
      return
    }

    if (!isFohPath) {
      router.replace('/table-bookings/foh')
    }
  }, [permissionsLoading, fohOnlyMode, isFohPath, router])

  if (!permissionsLoading && fohOnlyMode && !isFohPath) {
    return (
      <div className="flex items-center justify-center h-screen bg-bg">
        <p className="text-text-muted">Redirecting to Front of House...</p>
      </div>
    )
  }

  async function handleSignOut() {
    if (isSigningOut) {
      return
    }

    try {
      setIsSigningOut(true)
      const result = await signOutAction()

      if ('error' in result && result.error) {
        console.error('Failed to record sign out via server action:', result.error)
      }
    } catch (error) {
      console.error('Server action sign out failed:', error)
    } finally {
      try {
        await supabase.auth.signOut()
      } catch (error) {
        console.error('Client sign out failed:', error)
      }

      router.replace('/auth/login')
      router.refresh()
      setIsSigningOut(false)
    }
  }

  return (
    <AppShell
      userId={user.id}
      showSidebar={!fohOnlyMode}
      fohMode={fohOnlyMode}
      fohEmployeeId={fohEmployeeId ?? undefined}
      userName={user.name}
      userRole={userRoleLabel}
      isSuperAdmin={isSuperAdmin}
      onSignOut={handleSignOut}
      isSigningOut={isSigningOut}
      handover={handover}
    >
      <ReadOnlyBanner handover={handover} />
      {children}
    </AppShell>
  )
}

export default function AuthenticatedLayout({
  children,
  user,
  fohEmployeeId = null,
  initialPermissions,
  userRoleLabel = 'Staff',
  // Defaults to false so a caller that has not resolved the role hides
  // super-admin-only nav rather than showing it to everyone.
  isSuperAdmin = false,
  handover
}: {
  /** Links across and read-only banners while the rebuilt app takes over. */
  handover?: HandoverShell;
  children: React.ReactNode;
  user: ShellUser;
  /** The FOH-only user's own employee id, for the clock-in band. */
  fohEmployeeId?: string | null;
  initialPermissions?: UserPermission[];
  userRoleLabel?: string;
  isSuperAdmin?: boolean;
}) {
  return (
    <PermissionProvider initialPermissions={initialPermissions} isSuperAdmin={isSuperAdmin}>
      <AuthenticatedLayoutContent
        user={user}
        fohEmployeeId={fohEmployeeId}
        userRoleLabel={userRoleLabel}
        isSuperAdmin={isSuperAdmin}
        handover={handover}
      >
        {children}
      </AuthenticatedLayoutContent>
    </PermissionProvider>
  )
}
