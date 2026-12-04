'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { placePopover, type PopoverPlacement, type Rect } from './field-editor-math'

/** Everything the visible area of the screen allows (the visual viewport, which shrinks under a phone keyboard). */
function visibleArea(): Rect {
  const viewport = window.visualViewport
  if (viewport) return { left: viewport.offsetLeft, top: viewport.offsetTop, width: viewport.width, height: viewport.height }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]):not([tabindex="-1"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

export interface AnchoredPopoverProps {
  /** The box on the document the panel sits beside. */
  anchorRef: React.RefObject<HTMLElement | null>
  /** The dialog's name for a screen reader. */
  label: string
  /** Classes for the panel's colours, from the chrome. */
  className: string
  /** Pressing anywhere outside the panel and its box. */
  onOutside: () => void
  /** Escape. */
  onEscape: () => void
  minWidth?: number
  maxWidth?: number
  /** Keep Tab inside the panel while it is open. */
  trapFocus?: boolean
  testId?: string
  children: React.ReactNode
}

/**
 * A small panel beside a box on the document: below it by default, above when there is no room,
 * always inside the visible area (including above a phone keyboard), re-placed on scroll, resize
 * and when its own content changes height. Used by the text box and the signature chooser.
 */
export function AnchoredPopover({
  anchorRef,
  label,
  className,
  onOutside,
  onEscape,
  minWidth,
  maxWidth,
  trapFocus = false,
  testId = 'field-popover',
  children,
}: AnchoredPopoverProps): React.JSX.Element | null {
  const panelRef = useRef<HTMLDivElement>(null)
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null)
  const outside = useRef(onOutside)
  useEffect(() => {
    outside.current = onOutside
  })

  useLayoutEffect(() => {
    function place(): void {
      const anchor = anchorRef.current?.getBoundingClientRect()
      const panel = panelRef.current
      if (!anchor || !panel) return
      const next = placePopover({
        anchor: { left: anchor.left, top: anchor.top, width: anchor.width, height: anchor.height },
        height: panel.offsetHeight,
        viewport: visibleArea(),
        minWidth,
        maxWidth,
      })
      setPlacement((previous) =>
        previous && previous.left === next.left && previous.top === next.top && previous.width === next.width && previous.placement === next.placement && previous.maxHeight === next.maxHeight
          ? previous
          : next
      )
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    const observer = typeof ResizeObserver !== 'undefined' && panelRef.current ? new ResizeObserver(place) : null
    if (observer && panelRef.current) observer.observe(panelRef.current)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
      observer?.disconnect()
    }
  }, [anchorRef, minWidth, maxWidth])

  // Pressing anywhere outside the panel (and not on its own box) closes it.
  useEffect(() => {
    function onPointerDown(event: PointerEvent): void {
      const target = event.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      outside.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [anchorRef])

  // Escape closes it wherever focus is (a hidden file input, the page behind).
  const escape = useRef(onEscape)
  useEffect(() => {
    escape.current = onEscape
  })
  useEffect(() => {
    function onDocumentKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return
      event.preventDefault()
      escape.current()
    }
    document.addEventListener('keydown', onDocumentKeyDown)
    return () => document.removeEventListener('keydown', onDocumentKeyDown)
  }, [])

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (trapFocus && event.key === 'Tab') {
      const items = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || !panelRef.current?.contains(active))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !panelRef.current?.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }
  }

  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      data-testid={testId}
      data-placement={placement?.placement}
      className={cn('fixed z-20 flex flex-col gap-2 rounded-lg border p-3', className)}
      style={{
        left: placement?.left ?? 0,
        top: placement?.top ?? 0,
        width: placement?.width,
        // Until it has been placed it is measured but not seen. Never visibility:hidden, which
        // would stop an input taking focus (and so the phone keyboard) when the panel opens.
        opacity: placement ? 1 : 0,
        // Never taller than the visible area: the contents scroll inside, so Use/Done stays reachable.
        maxHeight: placement?.maxHeight,
        overflowY: 'auto',
      }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body
  )
}
