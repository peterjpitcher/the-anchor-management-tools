'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { MAX_TEXT_VALUE_LENGTH } from '@/lib/signing/uploads/limits'
import type { SignerField } from '@/lib/signing/uploads/types'
import { cn } from '@/lib/utils'
import { AnchoredPopover } from './AnchoredPopover'
import { needsPopover } from './field-editor-math'
import { FittedText } from './FittedText'
import type { UploadedSigningChrome } from './signing-chrome'
import { fieldLabelOf, type UploadedSigningFlow as FlowState } from './useUploadedSigning'

/**
 * A text box on the document, filled in where it sits. A box big enough to type in becomes a real
 * input inside itself; a box too small (the page is scaled down on a phone) gets a small popover
 * beside it with the same input and a Done button. Either way Enter or leaving saves, Escape puts
 * the old value back, and the value is shown in the box afterwards.
 */

type EditorMode = 'inline' | 'popover'

/** Decided once, when editing starts: the box does not change size while a person types in it. */
function useEditorMode(ref: React.RefObject<HTMLElement | null>, active: boolean): EditorMode | null {
  const [mode, setMode] = useState<EditorMode | null>(null)
  useLayoutEffect(() => {
    if (!active) {
      setMode(null)
      return
    }
    const rect = ref.current?.getBoundingClientRect()
    setMode(rect && !needsPopover(rect.width, rect.height) ? 'inline' : 'popover')
  }, [active, ref])
  return mode
}

interface Props {
  field: SignerField
  flow: FlowState
  chrome: UploadedSigningChrome
  id: string
  style: React.CSSProperties
  /** The frame's classes: position, border, text size. */
  frame: string
  /** The colour classes for the box's state. */
  tone: string
  done: boolean
  touch: string
}

export function TextFieldBox({ field, flow, chrome, id, style, frame, tone, done, touch }: Props): React.JSX.Element {
  const { classes } = chrome
  const frameRef = useRef<HTMLDivElement>(null)
  const original = useRef('')
  const closed = useRef(false)
  const label = fieldLabelOf(field)
  const required = field.required ? ', required' : ''
  const value = flow.values[field.id] ?? ''
  const editing = flow.editingId === field.id
  const mode = useEditorMode(frameRef, editing)
  const editorId = `uploaded-edit-${field.id}`

  // What the box held when it was opened, for Escape.
  useEffect(() => {
    if (!editing) return
    original.current = flow.values[field.id] ?? ''
    closed.current = false
  }, [editing])

  // The input has the keyboard as soon as it is on screen.
  useEffect(() => {
    if (mode) document.getElementById(editorId)?.focus({ preventScroll: true })
  }, [mode, editorId])

  function giveFocusBack(): void {
    window.setTimeout(() => frameRef.current?.focus({ preventScroll: true }), 0)
  }

  function commit(refocus: boolean): void {
    if (closed.current) return
    closed.current = true
    flow.finishEditing(field.id)
    if (refocus) giveFocusBack()
  }

  function cancel(): void {
    if (closed.current) return
    closed.current = true
    flow.cancelEditing(field.id, original.current)
    giveFocusBack()
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    // Keys typed in the box are the input's own, never the box's "open me" shortcut.
    event.stopPropagation()
    if (event.key === 'Enter') {
      event.preventDefault()
      commit(true)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      cancel()
    }
  }

  const { FieldInput } = chrome
  const input = (
    <FieldInput
      id={editorId}
      label={label}
      placement={mode === 'popover' ? 'popover' : 'inline'}
      value={value}
      maxLength={MAX_TEXT_VALUE_LENGTH}
      required={field.required}
      onChange={(next) => flow.setValue(field.id, next)}
      onKeyDown={onKeyDown}
      onClick={(event) => event.stopPropagation()}
      onBlur={mode === 'inline' ? () => commit(false) : undefined}
      className={classes.fieldInput}
    />
  )

  // Typing straight into the box.
  if (editing && mode === 'inline') {
    return (
      <div ref={frameRef} id={id} style={style} className={cn(frame, 'border-solid', tone)}>
        {input}
      </div>
    )
  }

  const shown = value || `${label}${field.required ? ' *' : ''}`
  return (
    <>
      <div
        ref={frameRef}
        id={id}
        role="button"
        aria-label={`${label}${required}${value ? `, filled in: ${value}` : ', empty'}`}
        aria-expanded={editing && mode === 'popover' ? true : undefined}
        tabIndex={0}
        style={style}
        className={cn(frame, done ? 'border-solid' : 'border-dashed', touch, tone)}
        onClick={() => flow.setEditingId(field.id)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            flow.setEditingId(field.id)
          }
        }}
      >
        <FittedText text={shown} heightFraction={0.5} maxSize={14} minSize={9} lineHeight={1.2} />
      </div>
      {editing && mode === 'popover' ? (
        <AnchoredPopover
          anchorRef={frameRef}
          label={label}
          className={classes.popover}
          onOutside={() => commit(false)}
          onEscape={cancel}
        >
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">{input}</div>
            <chrome.Button variant="primary" onClick={() => commit(true)}>
              Done
            </chrome.Button>
          </div>
        </AnchoredPopover>
      ) : null}
    </>
  )
}
