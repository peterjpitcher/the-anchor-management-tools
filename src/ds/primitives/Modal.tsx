'use client'

import { Fragment } from 'react'
import {
  Description,
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
  Transition,
  TransitionChild,
} from '@headlessui/react'
import { cn } from '@/lib/utils'
import { Icon } from '@/ds/icons'

type ModalWidth = 'sm' | 'md' | 'lg' | 'xl'

interface ModalProps {
  open: boolean
  onClose: () => void
  title?: string
  /**
   * One short line under the title (muted, sentence case). The dialog names it as its
   * description (`aria-describedby`), so screen readers read it with the title.
   */
  description?: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
  width?: ModalWidth
  /** @deprecated Use `width` instead */
  size?: ModalWidth
  /** @deprecated Accepted for backward compatibility */
  mobileFullscreen?: boolean
  /**
   * A visible close (X) button in the title bar. `'mobile'` (the default) shows it only below
   * the `sm` breakpoint, where the dialog is a bottom sheet and there is no Escape key; `true`
   * shows it everywhere, `false` never. Needs a `title` or `description` (the title bar).
   * It comes last in the tab order, so a dialog still opens with focus on its first field.
   */
  closeButton?: boolean | 'mobile'
}

const widthStyles: Record<ModalWidth, string> = {
  sm: 'max-w-[400px]',
  md: 'max-w-[500px]',
  lg: 'max-w-[640px]',
  xl: 'max-w-[800px]',
}

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  width,
  size,
  mobileFullscreen: _mfs,
  closeButton = 'mobile',
}: ModalProps) {
  const resolvedWidth = width ?? size ?? 'md'
  const hasHeader = Boolean(title || description)
  const showClose = hasHeader && closeButton !== false
  return (
    <Transition show={open} as={Fragment}>
      <Dialog onClose={onClose} className="relative z-50">
        <TransitionChild
          as={Fragment}
          enter="ease-out duration-200"
          enterFrom="opacity-0"
          enterTo="opacity-100"
          leave="ease-in duration-150"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <DialogBackdrop className="fixed inset-0 bg-overlay" />
        </TransitionChild>

        <div className="fixed inset-0 overflow-y-auto p-0 sm:p-4">
          <div className="flex min-h-full items-end justify-center sm:items-center">
            <TransitionChild
              as={Fragment}
              enter="ease-out duration-200"
              enterFrom="opacity-0 scale-95"
              enterTo="opacity-100 scale-100"
              leave="ease-in duration-150"
              leaveFrom="opacity-100 scale-100"
              leaveTo="opacity-0 scale-95"
            >
              {/* data-touch-targets: dialogs are portalled outside the page, so they opt in to the
                  44px touch floor themselves (globals.css, pointer: coarse only). Confirm dialogs
                  on the bar iPad were 31px otherwise (owner decision, 18 Sep 2026). */}
              <DialogPanel
                data-touch-targets=""
                className={cn(
                  'relative flex max-h-[92dvh] w-full flex-col overflow-hidden bg-surface rounded-t-xl shadow-lg sm:max-h-[calc(100dvh-2rem)] sm:rounded-lg',
                  widthStyles[resolvedWidth]
                )}
              >
                {hasHeader && (
                  <div
                    className={cn(
                      'px-4 py-4 border-b border-border sm:px-6',
                      showClose && 'pr-14',
                      closeButton === 'mobile' && 'sm:pr-6',
                    )}
                  >
                    {title && (
                      <DialogTitle className="text-base font-semibold text-text-strong">
                        {title}
                      </DialogTitle>
                    )}
                    {description && (
                      <Description
                        as={typeof description === 'string' ? 'p' : 'div'}
                        className={cn('text-sm text-text-muted', title && 'mt-1')}
                      >
                        {description}
                      </Description>
                    )}
                  </div>
                )}

                <div className="overflow-y-auto px-4 py-4 sm:px-6">{children}</div>

                {footer && (
                  <div className="flex flex-col-reverse gap-2 border-t border-border px-4 py-4 sm:flex-row sm:justify-end sm:gap-3 sm:px-6">
                    {footer}
                  </div>
                )}

                {showClose && (
                  <button
                    type="button"
                    onClick={onClose}
                    aria-label="Close dialog"
                    className={cn(
                      'absolute right-3 top-3 inline-flex items-center justify-center rounded-md p-1 text-text-muted transition-colors hover:bg-surface-hover hover:text-text focus-visible:outline-hidden focus-visible:shadow-ring',
                      closeButton === 'mobile' && 'sm:hidden',
                    )}
                  >
                    <Icon name="x" size={18} />
                  </button>
                )}
              </DialogPanel>
            </TransitionChild>
          </div>
        </div>
      </Dialog>
    </Transition>
  )
}
