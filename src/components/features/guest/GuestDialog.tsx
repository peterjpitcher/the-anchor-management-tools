'use client'

import { useEffect, useId, useRef } from 'react'

interface GuestDialogProps {
  open: boolean
  onClose: () => void
  title: string
  /** One short line under the title; the dialog names it as its description. */
  description: React.ReactNode
  /** The actions: buttons or links. The first one takes focus when the dialog opens. */
  children: React.ReactNode
}

/**
 * The guest pop-up: a small card over a dimmed page, on the guest design system.
 *
 * Built on the browser's own `<dialog>` opened with `showModal()`, which dims the page behind
 * it (`::backdrop`), keeps focus inside, makes the rest of the page inert and hands focus back
 * when it closes. It stays where it is in the page rather than being portalled to the body,
 * so it is still inside `GuestShell` and keeps the guest fonts and the gold focus ring (both
 * scoped to `.guest-theme`). It closes on Escape and on a tap outside the card. Any link inside
 * it closes it just after the click, so a link that opens a new tab still opens.
 */
export function GuestDialog({
  open,
  onClose,
  title,
  description,
  children,
}: GuestDialogProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const id = useId()
  const titleId = `${id}-title`
  const descriptionId = `${id}-description`

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && !dialog.open) {
      dialog.showModal()
      dialog.querySelector<HTMLElement>('a, button')?.focus()
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        // Escape: let React's state close it, so `open` stays the one source of truth.
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        // A tap on the dimmed page lands on the <dialog> itself, outside the card.
        if (event.target === event.currentTarget) onClose()
      }}
      className="m-auto w-full max-w-md bg-transparent px-4 backdrop:bg-overlay"
    >
      <div
        onClickCapture={(event) => {
          if ((event.target as HTMLElement).closest('a')) window.setTimeout(onClose, 0)
        }}
        className="flex flex-col gap-guest-lg rounded-guest-card border border-guest-border border-t-3 border-t-anchor-gold bg-guest-surface p-6 shadow-guest-card"
      >
        <div className="flex flex-col gap-2">
          <h2 id={titleId} className="font-anchor-display text-guest-figure text-guest-text-strong">
            {title}
          </h2>
          <p id={descriptionId} className="font-anchor-body text-guest-lead text-guest-text">
            {description}
          </p>
        </div>
        <div className="flex flex-col gap-3">{children}</div>
      </div>
    </dialog>
  )
}
