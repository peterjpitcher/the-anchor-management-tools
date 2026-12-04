'use client'

import { useRef } from 'react'
import {
  GuestAlert,
  GuestButton,
  GuestCard,
  GuestCardHeader,
  GuestChoice,
  GuestField,
  GuestInput,
  GuestTextarea,
  guestFieldControlProps,
} from '@/components/features/guest'
import type {
  ChromeAlertProps,
  ChromeButtonProps,
  ChromeCardProps,
  ChromeCheckboxProps,
  ChromeFieldInputProps,
  ChromeFilePickerProps,
  ChromeInputProps,
  ChromeNoteProps,
  ChromeTextareaProps,
  UploadedSigningChrome,
} from '@/components/features/signing/uploaded/signing-chrome'
import { UploadedSigningFlow } from '@/components/features/signing/uploaded/UploadedSigningFlow'
import type { UploadedSigningModel } from '@/lib/signing/uploads/signer-model'
import { GUEST_MUTED_CLASS, GUEST_NOTE_CLASS } from '../styles'

/**
 * The signer's page for an uploaded document in The Anchor's guest look. Sits inside GuestShell.
 * The body is shared with Orange Jelly's view (SigningUploadedStaffView); this file supplies the
 * Guest* controls and the guest colours, so nothing of the other brand reaches this page.
 */

function ChromeButton({ children, onClick, type = 'button', variant = 'secondary', disabled, loading, pressed }: ChromeButtonProps): React.JSX.Element {
  const guestVariant = pressed !== undefined ? 'choice' : variant === 'secondary' ? 'outline' : variant
  return (
    <GuestButton
      as="button"
      type={type}
      variant={guestVariant}
      size="md"
      pressed={pressed}
      disabled={disabled}
      loading={loading}
      onClick={onClick}
    >
      {children}
    </GuestButton>
  )
}

function ChromeInput({ id, label, hint, value, onChange, onBlur, type = 'text', autoComplete, maxLength, disabled, required }: ChromeInputProps): React.JSX.Element {
  return (
    <GuestField id={id} label={label} hint={hint} required={required}>
      <GuestInput
        {...guestFieldControlProps({ id, hint, required })}
        type={type}
        autoComplete={autoComplete}
        maxLength={maxLength}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
    </GuestField>
  )
}

function ChromeFieldInput({ id, label, placement, onChange, required, className, ...props }: ChromeFieldInputProps): React.JSX.Element {
  const input = (
    <GuestInput
      {...props}
      id={id}
      aria-label={placement === 'inline' ? `${label}${required ? ', required' : ''}` : undefined}
      aria-required={required || undefined}
      autoComplete="off"
      enterKeyHint="done"
      onChange={(event) => onChange(event.target.value)}
      className={`${className} ${placement === 'inline' ? 'absolute inset-0 h-full w-full rounded-sm px-2 text-sm' : 'min-h-touch w-full text-base'}`}
    />
  )
  if (placement === 'inline') return input
  return (
    <GuestField id={id} label={label} required={required}>
      {input}
    </GuestField>
  )
}

function ChromeTextarea({ id, label, hint, value, onChange, rows, maxLength }: ChromeTextareaProps): React.JSX.Element {
  return (
    <GuestField id={id} label={label} hint={hint}>
      <GuestTextarea
        {...guestFieldControlProps({ id, hint })}
        rows={rows}
        maxLength={maxLength}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </GuestField>
  )
}

function ChromeCheckbox({ id, label, checked, onChange, disabled }: ChromeCheckboxProps): React.JSX.Element {
  return (
    <GuestChoice
      type="checkbox"
      id={id}
      name={id}
      checked={checked}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
      label={label}
    />
  )
}

function ChromeFilePicker({ children, accept, onFile, disabled, loading }: ChromeFilePickerProps): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) onFile(file)
        }}
      />
      <GuestButton as="button" type="button" variant="outline" size="md" disabled={disabled} loading={loading} onClick={() => inputRef.current?.click()}>
        {children}
      </GuestButton>
    </>
  )
}

function ChromeAlert({ tone, title, children, role, id }: ChromeAlertProps): React.JSX.Element {
  const guestTone = tone === 'danger' ? 'problem' : tone === 'success' ? 'success' : 'notice'
  return (
    <GuestAlert id={id} tone={guestTone} title={title} role={role}>
      {children}
    </GuestAlert>
  )
}

function ChromeCard({ title, id, children }: ChromeCardProps): React.JSX.Element {
  return (
    <div id={id}>
      <GuestCard>
        <div className="flex flex-col gap-3">
          {title ? <GuestCardHeader title={title} /> : null}
          {children}
        </div>
      </GuestCard>
    </div>
  )
}

function ChromeNote({ children, fine, id, role }: ChromeNoteProps): React.JSX.Element {
  return (
    <p id={id} role={role} className={fine ? GUEST_NOTE_CLASS : GUEST_MUTED_CLASS}>
      {children}
    </p>
  )
}

const GUEST_CHROME: UploadedSigningChrome = {
  titleCase: false,
  Button: ChromeButton,
  Input: ChromeInput,
  FieldInput: ChromeFieldInput,
  Textarea: ChromeTextarea,
  Checkbox: ChromeCheckbox,
  FilePicker: ChromeFilePicker,
  Alert: ChromeAlert,
  Card: ChromeCard,
  Note: ChromeNote,
  classes: {
    bar: 'border-guest-border bg-guest-surface text-guest-text shadow-guest-card',
    ink: 'text-guest-text-strong',
    fieldTodo: 'border-anchor-gold-dark bg-anchor-cream text-guest-text',
    fieldCurrent: 'border-anchor-green bg-anchor-cream text-guest-text',
    fieldDone: 'border-anchor-green bg-guest-sunk text-guest-text',
    fieldProblem: 'border-anchor-danger bg-guest-danger-soft text-anchor-danger',
    fieldAuto: 'border-guest-border-strong bg-guest-sunk text-guest-text-muted',
    pad: 'border-guest-border-strong bg-guest-surface',
    fieldInput: 'border-anchor-green bg-guest-surface text-guest-text placeholder:text-guest-text-muted',
    popover: 'border-guest-border bg-guest-surface text-guest-text shadow-guest-card',
  },
}

export function SigningUploadedGuestView({ model }: { model: UploadedSigningModel }): React.JSX.Element {
  return <UploadedSigningFlow model={model} chrome={GUEST_CHROME} />
}
