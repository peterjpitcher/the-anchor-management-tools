'use client'

import { cloneElement, isValidElement, useId, type HTMLAttributes, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface FieldProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  label?: ReactNode
  error?: string
  hint?: string
  required?: boolean
  children: React.ReactNode
  /** @deprecated The control id is normally read from the child. */
  htmlFor?: string
  /** @deprecated Field typography is standardised. */
  size?: 'sm' | 'md' | 'lg'
}

export function Field({
  label,
  error,
  hint,
  required,
  children,
  htmlFor,
  size: _size = 'md',
  className,
  ...rest
}: FieldProps) {
  const id = useId()
  const fieldId = `${id}-field`
  const errorId = `${id}-error`
  const hintId = `${id}-hint`
  const resolvedHint = hint
  const resolvedFieldId = htmlFor ?? (
    isValidElement<Record<string, unknown>>(children)
      ? String(children.props.id ?? fieldId)
      : undefined
  )
  const describedBy = [
    resolvedHint ? hintId : null,
    error ? errorId : null,
  ].filter(Boolean).join(' ') || undefined
  // Only add what this Field has. An undefined aria-invalid or aria-describedby here would
  // override the ones a DS control sets from its own error and hint.
  const child = isValidElement<Record<string, unknown>>(children)
    ? cloneElement(children, {
        id: children.props.id ?? resolvedFieldId,
        ...(describedBy
          ? { 'aria-describedby': [children.props['aria-describedby'], describedBy].filter(Boolean).join(' ') }
          : {}),
        ...(error ? { 'aria-invalid': true } : {}),
      })
    : children

  return (
    <div
      className={cn('flex flex-col gap-1.5', className)}
      {...rest}
    >
      {label && (
        <label
          htmlFor={resolvedFieldId}
          className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-text-muted"
        >
          <span>
            {label}
            {required && <span className="ml-0.5 text-danger">*</span>}
          </span>
        </label>
      )}

      <div className="flex flex-col gap-1.5">
        {child}
        {resolvedHint && (
          <p id={hintId} className="text-xs text-text-soft">
            {resolvedHint}
          </p>
        )}
        {error && (
          <p id={errorId} className="text-xs text-danger-fg" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
