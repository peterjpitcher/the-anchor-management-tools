'use client'

import { useState, useCallback, useMemo, type ReactNode } from 'react'
import { Sidebar } from './Sidebar'
import { handoverHref, type HandoverShell } from '@/lib/handover/shell'
import { filterNavGroupsForPermissions, NAV_GROUPS } from './SidebarNav'
import { Topbar } from './Topbar'
import { FohClockBand } from './FohClockBand'
import { MobileBottomNav, MobileDrawer, MobileTopbar } from './MobileChrome'
import { NavCountsProvider } from './NavCountsContext'
import { cn } from '@/lib/utils'
import { useNavigationPreferences } from './useNavigationPreferences'
import { usePermissions } from '@/contexts/PermissionContext'

interface AppShellProps {
  /** Links across to the rebuilt app while it takes over. */
  handover?: HandoverShell
  children: ReactNode
  showSidebar?: boolean
  fohMode?: boolean
  fohEmployeeId?: string
  userName: string
  userId?: string
  userRole: string
  /**
   * Drives the super-admin-only nav items. Resolved on the server from the
   * user's roles, never inferred from the userRole display label. Hiding an item
   * is a courtesy: the pages and actions behind it re-check the role themselves.
   */
  isSuperAdmin?: boolean
  onSignOut: () => void
  isSigningOut: boolean
}

export function AppShell({
  children,
  showSidebar = true,
  fohMode = false,
  fohEmployeeId,
  userName,
  userId,
  userRole,
  isSuperAdmin = false,
  onSignOut,
  isSigningOut,
  handover,
}: AppShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false)
  const { hasPermission } = usePermissions()
  const navGroups = useMemo(
    () => filterNavGroupsForPermissions(NAV_GROUPS, hasPermission, { isSuperAdmin }).map((group) => ({
      ...group,
      // A module that has moved opens in the new app (SW-13).
      items: group.items.map((item) => ({ ...item, href: handoverHref(item.href, handover) })),
    })),
    [hasPermission, isSuperAdmin, handover],
  )

  const preferences = useNavigationPreferences(`anchor-navigation:${userId ?? userName}`)
  const toggleGroup = (label: string) => preferences.setCollapsedGroups(
    preferences.collapsedGroups.includes(label)
      ? preferences.collapsedGroups.filter(group => group !== label)
      : [...preferences.collapsedGroups, label],
  )

  const openMobile = useCallback(() => setMobileOpen(true), [])
  const closeMobile = useCallback(() => setMobileOpen(false), [])

  const shell = (
    // `min-h-dvh`, not `min-h-screen`. min-height always beats height in CSS, so
    // pairing `min-h-screen` (100vh) with `h-[100dvh]` left the shell taller
    // than the visible viewport whenever a mobile browser toolbar was showing.
    // The bottom tab bar, Messages included, sat underneath the browser chrome,
    // and because the shell is overflow-hidden with the scrolling on <main>, the
    // page could never be scrolled to bring it back.
    // Print: the chrome hides and the scroll containers open up, so a printed page (the
    // weekly Insights report above all) runs across pages instead of being cut at one screen.
    <div className={cn('flex min-h-dvh bg-bg print:block print:h-auto print:min-h-0 print:overflow-visible print:bg-surface', showSidebar && !fohMode && 'max-shell:h-[100dvh] max-shell:flex-col max-shell:overflow-hidden')}>
      {/* One skip link and one <main> for every page, whatever the page renders. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-50 focus:rounded-default focus:bg-surface focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-text focus:shadow-lg"
      >
        Skip to main content
      </a>
      {/* Desktop sidebar. Its badges read the NavCountsProvider below, which is
          mounted on `showSidebar && !fohMode`. The caller keeps `showSidebar`
          and `!fohMode` equal, so the sidebar is always inside the provider; if
          that ever diverges, badges fall back to empty (no crash). */}
      {showSidebar && (
        <div className="contents print:hidden">
        <Sidebar
          navGroups={navGroups}
          collapsedGroups={preferences.collapsedGroups}
          onToggleGroup={toggleGroup}
          userName={userName}
          userRole={userRole}
          onSignOut={onSignOut}
          isSigningOut={isSigningOut}
        />
        </div>
      )}

      {/* Mobile drawer and tab chrome — hidden in FOH chromeless mode. */}
      {showSidebar && !fohMode && (
        <MobileDrawer
          open={mobileOpen}
          onClose={closeMobile}
          navGroups={navGroups}
          userName={userName}
          userRole={userRole}
          onSignOut={onSignOut}
          isSigningOut={isSigningOut}
        />
      )}


      {/* Main content area */}
      <div className="flex-1 min-w-0 flex flex-col max-shell:min-h-0 print:block">
        <div className="contents print:hidden">
          {showSidebar && !fohMode ? (
            <MobileTopbar onMenuOpen={openMobile} />
          ) : (
            <Topbar
              fohMode={fohMode}
              userName={userName}
              onSignOut={onSignOut}
              isSigningOut={isSigningOut}
            />
          )}
          {fohMode && fohEmployeeId && (
            <FohClockBand employeeId={fohEmployeeId} />
          )}
        </div>
        {/* The bottom tab bar is a flex sibling in normal flow, not an overlay,
            and it carries its own safe-area padding, so <main> only needs
            ordinary bottom padding. Reserving a further 88px plus the inset on
            top of that left a dead band at the foot of every mobile page. */}
        <main
          id="main-content"
          tabIndex={-1}
          className={cn(
            'focus:outline-hidden',
            'flex-1 overflow-auto bg-bg print:overflow-visible print:bg-surface print:!p-0',
            showSidebar && !fohMode
              ? 'px-4 pt-3 pb-6 shell:px-shell-pad-x shell:pt-shell-pad-top shell:pb-shell-pad-bottom'
              : 'px-4 pt-3 pb-10 shell:px-shell-pad-x shell:pt-shell-pad-top shell:pb-shell-pad-bottom',
          )}
        >
          {children}
        </main>
      </div>

      {showSidebar && !fohMode && (
        <div className="contents print:hidden">
          <MobileBottomNav navGroups={navGroups} onMore={openMobile} />
        </div>
      )}
    </div>
  )

  // Fetch the nav badge counts once for the whole shell. Only mount the
  // provider when the nav surfaces render (never in FOH/chromeless mode), so
  // FOH does no polling — matching the previous per-component behaviour.
  return showSidebar && !fohMode ? <NavCountsProvider>{shell}</NavCountsProvider> : shell
}
