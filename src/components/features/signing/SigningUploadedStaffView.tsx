'use client'

import { Alert, Button, Card, CardBody, CardHeader, Checkbox, FileButton, Input, Textarea } from '@/ds'
import type {
  ChromeAlertProps,
  ChromeButtonProps,
  ChromeCardProps,
  ChromeCheckboxProps,
  ChromeFilePickerProps,
  ChromeInputProps,
  ChromeNoteProps,
  ChromeTextareaProps,
  UploadedSigningChrome,
} from '@/components/features/signing/uploaded/signing-chrome'
import { UploadedSigningFlow } from '@/components/features/signing/uploaded/UploadedSigningFlow'
import type { UploadedSigningModel } from '@/lib/signing/uploads/signer-model'

/**
 * The signer's page for an uploaded document in the Orange Jelly look. Sits inside
 * StandaloneShell. The body is shared with The Anchor's view (SigningUploadedGuestView); this
 * file only supplies the design-system controls and colours.
 */

function ChromeButton({ children, onClick, type = 'button', variant = 'secondary', disabled, loading, pressed, id, ...aria }: ChromeButtonProps): React.JSX.Element {
  return (
    <Button
      id={id}
      type={type}
      variant={variant}
      disabled={disabled}
      loading={loading}
      aria-pressed={pressed}
      aria-label={aria['aria-label']}
      aria-describedby={aria['aria-describedby']}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}

function ChromeInput({ onChange, ...props }: ChromeInputProps): React.JSX.Element {
  return <Input {...props} onChange={(event) => onChange(event.target.value)} />
}

function ChromeTextarea({ onChange, ...props }: ChromeTextareaProps): React.JSX.Element {
  return <Textarea {...props} onChange={(event) => onChange(event.target.value)} />
}

function ChromeCheckbox(props: ChromeCheckboxProps): React.JSX.Element {
  return <Checkbox {...props} />
}

function ChromeFilePicker({ children, accept, onFile, disabled, loading }: ChromeFilePickerProps): React.JSX.Element {
  return (
    <FileButton
      accept={accept}
      disabled={disabled}
      loading={loading}
      variant="secondary"
      onFiles={(files) => {
        if (files[0]) onFile(files[0])
      }}
    >
      {children}
    </FileButton>
  )
}

function ChromeAlert({ tone, title, children, role, id }: ChromeAlertProps): React.JSX.Element {
  return (
    <div id={id}>
      <Alert tone={tone} title={title} role={role}>
        {children}
      </Alert>
    </div>
  )
}

function ChromeCard({ title, id, children }: ChromeCardProps): React.JSX.Element {
  return (
    <div id={id}>
      <Card>
        {title ? <CardHeader title={title} /> : null}
        <CardBody>{children}</CardBody>
      </Card>
    </div>
  )
}

function ChromeNote({ children, fine, id, role }: ChromeNoteProps): React.JSX.Element {
  return (
    <p id={id} role={role} className={fine ? 'text-xs text-text-muted' : 'text-sm text-text-muted'}>
      {children}
    </p>
  )
}

const STAFF_CHROME: UploadedSigningChrome = {
  titleCase: true,
  Button: ChromeButton,
  Input: ChromeInput,
  Textarea: ChromeTextarea,
  Checkbox: ChromeCheckbox,
  FilePicker: ChromeFilePicker,
  Alert: ChromeAlert,
  Card: ChromeCard,
  Note: ChromeNote,
  classes: {
    bar: 'border-border bg-surface text-text shadow-sm',
    ink: 'text-text',
    fieldTodo: 'border-primary bg-primary-soft text-primary-soft-fg',
    fieldCurrent: 'border-info bg-info-soft text-info-fg',
    fieldDone: 'border-success bg-success-soft text-success-fg',
    fieldProblem: 'border-danger bg-danger-soft text-danger-fg',
    fieldAuto: 'border-border-strong bg-surface-2 text-text-muted',
    pad: 'border-border-strong bg-surface',
  },
}

export function SigningUploadedStaffView({ model }: { model: UploadedSigningModel }): React.JSX.Element {
  return <UploadedSigningFlow model={model} chrome={STAFF_CHROME} />
}
