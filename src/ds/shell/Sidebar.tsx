'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { Icon } from '@/ds/icons'
import { SidebarNav } from './SidebarNav'
import { UserFooter } from './UserFooter'
import type { NavGroup } from './SidebarNav'

export interface SidebarProps {
  navGroups?: NavGroup[]
  userName?: string
  userRole?: string
  onSignOut?: () => void
  isSigningOut?: boolean
  onNavigate?: () => void
  collapsedGroups?: string[]
  onToggleGroup?: (label: string) => void
  children?: ReactNode
}

/**
 * How long the mouse must rest on the rail before it opens. Without it the menu
 * sprang open over the page whenever the pointer crossed the left edge on its
 * way somewhere else.
 */
const HOVER_INTENT_MS = 150

/**
 * What opened the rail. A mouse opens it by hovering and closes it by leaving.
 * A finger cannot hover, so on a touch screen wide enough for the rail (an
 * iPhone Duo opened out, a large iPad, a phone on its side) it opens from the
 * menu button and stays open until a page is chosen, the page beside it is
 * tapped, the button is tapped again or Escape is pressed. None of this pins
 * the menu: it always overlays the page and never takes width from it.
 */
type OpenedBy = 'hover' | 'toggle' | 'keyboard'

export function Sidebar({ navGroups, userName, userRole, onSignOut, isSigningOut, onNavigate,
  collapsedGroups, onToggleGroup, children }: SidebarProps) {
  const [openedBy, setOpenedBy] = useState<OpenedBy | null>(null)
  const open = openedBy !== null
  const panelRef = useRef<HTMLDivElement>(null)
  const hoverTimer = useRef<number | null>(null)
  const pathname = usePathname()

  const cancelHover = useCallback(() => {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
  }, [])
  const close = useCallback(() => {
    cancelHover()
    setOpenedBy(null)
  }, [cancelHover])

  useEffect(() => close(), [pathname, close])
  useEffect(() => cancelHover, [cancelHover])

  // A tap or click anywhere outside the open rail closes it. Listening on
  // pointerdown in the capture phase lets that same tap still reach the page.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) close()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, close])

  const navigate = () => {
    // Focus remains on the link for keyboard users, but no longer holds the rail open.
    close()
    onNavigate?.()
  }
  const toggle = () => {
    cancelHover()
    // The mouse usually opens the rail by hovering before it reaches the button,
    // so a click on an already hover-opened rail keeps it open rather than
    // shutting it under the pointer.
    setOpenedBy(current => (current === null ? 'toggle' : current === 'hover' ? 'toggle' : null))
  }
  const mainGroups = navGroups?.filter(group => group.label !== 'Admin')
  const settingsGroups = navGroups?.filter(group => group.label === 'Admin')

  return (
    <div className="ds-sidebar-rail relative hidden shell:block">
      <div ref={panelRef} className="ds-sidebar flex h-full flex-col bg-sidebar" data-expanded={open}
        onPointerEnter={event => {
          if (event.pointerType === 'touch' || open) return
          cancelHover()
          hoverTimer.current = window.setTimeout(() => {
            hoverTimer.current = null
            setOpenedBy(current => current ?? 'hover')
          }, HOVER_INTENT_MS)
        }}
        onPointerLeave={event => {
          // A touch screen fires pointerleave after every tap, because a finger
          // cannot hover. Treating that as leaving shut the menu on the first tap
          // inside it.
          if (event.pointerType === 'touch') return
          close()
        }}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}
        onKeyDown={event => {
          // Portalled dialogs bubble through React but have their own dismissal keys.
          if (!event.currentTarget.contains(event.target as Node)) return
          if (event.key === 'Tab') setOpenedBy(current => current ?? 'keyboard')
          if (event.key === 'Escape') close()
        }}>
        <div className="ds-sidebar-brand shrink-0 text-sidebar-fg">
          {/* One toggle, always mounted, so focus is never dropped when the rail
              opens and its state is always announced. On a touch screen it shows
              a menu icon when closed and a close icon when open; with a mouse it
              shows the logo, as before. */}
          <button type="button"
            className={open
              ? 'ds-sidebar-toggle relative block w-full px-5 pt-4 text-left'
              : 'ds-sidebar-toggle grid h-12 w-full place-items-center hover:bg-sidebar-hover-bg'}
            aria-label={open ? 'Close menu' : 'Open menu'} aria-expanded={open} onClick={toggle}>
            {open ? (
              <>
                <img src="/orange-jelly/logo-horizontal-white.png" alt="" className="h-auto w-full" />
                <span className="ds-touch-only absolute right-1 top-1 place-items-center h-10 w-10" aria-hidden="true">
                  <Icon name="x" size={20} />
                </span>
              </>
            ) : (
              <>
                <img src="/orange-jelly/logo-icon-white.png" alt="" className="ds-mouse-only h-8 w-8 object-contain" />
                <span className="ds-touch-only place-items-center" aria-hidden="true">
                  <Icon name="menu" size={22} />
                </span>
              </>
            )}
          </button>
        </div>
        <div className="ds-sidebar-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden py-0.5">
          {mainGroups ? <SidebarNav items={mainGroups} onNavigate={navigate} collapsedGroups={collapsedGroups} onToggleGroup={onToggleGroup} /> : children}
        </div>
        {!!settingsGroups?.length && <div className="shrink-0 border-t border-sidebar-border py-0.5">
          <SidebarNav items={settingsGroups} onNavigate={navigate} collapsedGroups={collapsedGroups} onToggleGroup={onToggleGroup} ariaLabel="Account and settings" />
        </div>}
        {userName && onSignOut && <UserFooter userName={userName} userRole={userRole ?? ''}
          onSignOut={onSignOut} isSigningOut={isSigningOut ?? false} onNavigate={navigate} />}
      </div>
    </div>
  )
}
