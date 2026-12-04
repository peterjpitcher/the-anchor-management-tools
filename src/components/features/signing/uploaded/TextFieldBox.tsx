'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MAX_TEXT_VALUE_LENGTH } from '@/lib/signing/uploads/limits'
import type { SignerField } from '@/lib/signing/uploads/types'
import { cn } from '@/lib/utils'
import { needsPopover, placePopover, type PopoverPlacement, type Rect } from './field-editor-math'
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

/** Everything the visible area of the screen allows (the visual viewport, which shrinks under a phone keyboard). */
function visibleArea(): Rect {
  const viewport = window.visualViewport
  if (viewport) return { left: viewport.offsetLeft, top: viewport.offsetTop, width: viewport.width, height: viewport.height }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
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
  const popoverRef = useRef<HTMLDivElement>(null)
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
        <FieldPopover
          anchorRef={frameRef}
          popoverRef={popoverRef}
          label={`${label}${field.required ? ' *' : ''}`}
          input={input}
          popoverClass={classes.popover}
          Button={chrome.Button}
          onDone={() => commit(true)}
          onOutside={() => commit(false)}
          onEscape={cancel}
        />
      ) : null}
    </>
  )
}

interface PopoverProps {
  anchorRef: React.RefObject<HTMLElement | null>
  popoverRef: React.RefObject<HTMLDivElement | null>
  label: string
  input: React.ReactNode
  popoverClass: string
  Button: UploadedSigningChrome['Button']
  onDone: () => void
  onOutside: () => void
  onEscape: () => void
}

/** A small panel beside the box: label, the input, Done. Below the box by default, above when there is no room. */
function FieldPopover({ anchorRef, popoverRef, label, input, popoverClass, Button, onDone, onOutside, onEscape }: PopoverProps): React.JSX.Element | null {
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null)
  const outside = useRef(onOutside)
  useEffect(() => {
    outside.current = onOutside
  })

  useLayoutEffect(() => {
    function place(): void {
      const anchor = anchorRef.current?.getBoundingClientRect()
      const panel = popoverRef.current
      if (!anchor || !panel) return
      const next = placePopover({
        anchor: { left: anchor.left, top: anchor.top, width: anchor.width, height: anchor.height },
        height: panel.offsetHeight,
        viewport: visibleArea(),
      })
      setPlacement((previous) =>
        previous && previous.left === next.left && previous.top === next.top && previous.width === next.width ? previous : next
      )
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
    }
  }, [anchorRef, popoverRef])

  // Pressing anywhere outside the popover (and not on its own box) saves and closes it.
  useEffect(() => {
    function onPointerDown(event: PointerEvent): void {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      outside.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [anchorRef, popoverRef])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={label}
      data-testid="field-popover"
      data-placement={placement?.placement}
      className={cn('fixed z-20 flex flex-col gap-2 rounded-lg border p-3', popoverClass)}
      style={{
        left: placement?.left ?? 0,
        top: placement?.top ?? 0,
        width: placement?.width,
        // Until it has been placed it is measured but not seen. Never visibility:hidden, which
        // would stop the input taking focus (and so the phone keyboard) when the popover opens.
        opacity: placement ? 1 : 0,
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onEscape()
        }
      }}
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">{input}</div>
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>,
    document.body
  )
}
