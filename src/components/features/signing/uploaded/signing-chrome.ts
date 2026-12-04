import type { ComponentType, ReactNode } from 'react'

/**
 * The controls and colours the signer's page borrows from its brand. The page body
 * (UploadedSigningFlow) is the same for Orange Jelly and The Anchor and holds no brand class of
 * its own: it asks the chrome for every button, field, tick box, banner, card and colour. The
 * two wrappers build a chrome from the design-system components (SigningUploadedStaffView) or
 * from the Guest* components (SigningUploadedGuestView), so neither brand's look reaches the
 * other. Types only: safe to import from anywhere.
 */

export interface ChromeButtonProps {
  children: ReactNode
  onClick?: () => void
  type?: 'button' | 'submit'
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'link'
  disabled?: boolean
  loading?: boolean
  /** A toggle that is currently on. Exposed as aria-pressed. */
  pressed?: boolean
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
}

export interface ChromeInputProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  hint?: string
  type?: 'text' | 'email'
  autoComplete?: string
  maxLength?: number
  disabled?: boolean
  required?: boolean
}

/** The input a text box on the document is typed into: filling its box, or in the popover beside it. */
export interface ChromeFieldInputProps {
  id: string
  /** Shown above the input in the popover; for the input in the box itself it is only the accessible name. */
  label: string
  placement: 'inline' | 'popover'
  value: string
  onChange: (value: string) => void
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void
  onClick?: (event: React.MouseEvent<HTMLInputElement>) => void
  onBlur?: () => void
  maxLength?: number
  required?: boolean
  /** Colour classes from `classes.fieldInput`. */
  className: string
}

export interface ChromeTextareaProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  hint?: string
  rows?: number
  maxLength?: number
}

export interface ChromeCheckboxProps {
  id: string
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}

export interface ChromeFilePickerProps {
  /** The button's words. */
  children: ReactNode
  accept: string
  onFile: (file: File) => void
  disabled?: boolean
  loading?: boolean
}

export interface ChromeAlertProps {
  tone: 'info' | 'success' | 'warning' | 'danger'
  title?: string
  children: ReactNode
  /** `alert` for something that went wrong, `status` for news. */
  role?: 'alert' | 'status'
  id?: string
}

export interface ChromeCardProps {
  title?: string
  id?: string
  children: ReactNode
}

export interface ChromeNoteProps {
  children: ReactNode
  /** Smaller print. */
  fine?: boolean
  id?: string
  role?: 'status'
}

/** Whole class strings for the few colours the page itself draws (never built at runtime). */
export interface ChromeClasses {
  /** The sticky bar at the foot of the page: background, border and shadow. */
  bar: string
  /** Text colour of a signature, a typed value and a drawn stroke on the white page. */
  ink: string
  /** A box on the document: still to do, the one being worked on, filled in, and one the server says is missing. */
  fieldTodo: string
  fieldCurrent: string
  fieldDone: string
  fieldProblem: string
  /** A box that fills itself in (date signed, full name). */
  fieldAuto: string
  /** The dashed frame of the drawing pad. */
  pad: string
  /** The text input typed into on the document, and the popover that holds one beside a small box. */
  fieldInput: string
  popover: string
}

export interface UploadedSigningChrome {
  /** Staff screens use Title Case on buttons; the guest pages use sentence case. */
  titleCase: boolean
  Button: ComponentType<ChromeButtonProps>
  Input: ComponentType<ChromeInputProps>
  FieldInput: ComponentType<ChromeFieldInputProps>
  Textarea: ComponentType<ChromeTextareaProps>
  Checkbox: ComponentType<ChromeCheckboxProps>
  FilePicker: ComponentType<ChromeFilePickerProps>
  Alert: ComponentType<ChromeAlertProps>
  Card: ComponentType<ChromeCardProps>
  Note: ComponentType<ChromeNoteProps>
  classes: ChromeClasses
}
