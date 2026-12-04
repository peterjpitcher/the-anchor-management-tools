'use client'

import { useRef } from 'react'
import { IconButton, Icon } from '@/ds'
import { newDraftField } from '@/lib/signing/uploads/fields'
import type { DraftField, DraftRecipient, UploadFieldType } from '@/lib/signing/uploads/types'
import { cn } from '@/lib/utils'
import {
  RESIZE_HANDLES,
  fieldAccessibleName,
  isNudgeKey,
  moveRect,
  nudgeRect,
  placementRect,
  pointToFraction,
  resizeRect,
  signerColourFor,
  type PixelSize,
  type ResizeHandle,
} from './canvas-math'
import { FieldBox } from './FieldBox'

export interface FieldCanvasProps {
  /** Pixels. The size of the page this canvas sits on. */
  pageSize: { width: number; height: number }
  /** 1-based page number. Only fields on this page are drawn. */
  page: number
  fields: DraftField[]
  /** Used for colours and for the names screen readers hear. */
  recipients: DraftRecipient[]
  selectedId: string | null
  /** Click to place. With no tool, a click on the page only clears the selection. */
  tool: { type: UploadFieldType; recipientKey: string; label?: string | null } | null
  onPlace(field: DraftField): void
  /** A move or resize, already clamped to the page and the minimum size. */
  onChange(field: DraftField): void
  onSelect(id: string | null): void
  onDelete(id: string): void
}

interface DragState {
  mode: 'move' | 'resize'
  handle: ResizeHandle | null
  pointerId: number
  startX: number
  startY: number
  start: DraftField
  size: PixelSize
}

/** Whole class strings for each handle, so Tailwind can see them. */
const HANDLE_CLASS: Record<ResizeHandle, string> = {
  nw: '-left-1.5 -top-1.5 cursor-nwse-resize',
  n: 'left-1/2 -top-1.5 -translate-x-1/2 cursor-ns-resize',
  ne: '-right-1.5 -top-1.5 cursor-nesw-resize',
  e: '-right-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize',
  se: '-bottom-1.5 -right-1.5 cursor-nwse-resize',
  s: '-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize',
  sw: '-bottom-1.5 -left-1.5 cursor-nesw-resize',
  w: '-left-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize',
}

const pct = (fraction: number): string => `${fraction * 100}%`

/**
 * The placement layer over one page: click to place the chosen tool, drag a field to move it, drag
 * a handle to resize it, arrow keys to nudge (Shift for a bigger step, Alt to resize), Delete or
 * Backspace to remove. Positions are fractions of the displayed page from its top-left, so the
 * layer is correct at any zoom or container width: only `pageSize` changes.
 */
export function FieldCanvas({
  pageSize,
  page,
  fields,
  recipients,
  selectedId,
  tool,
  onPlace,
  onChange,
  onSelect,
  onDelete,
}: FieldCanvasProps): React.ReactElement {
  const layerRef = useRef<HTMLDivElement>(null)
  const drag = useRef<DragState | null>(null)
  const pageFields = fields.filter((field) => field.page === page)

  /** The layer as drawn right now (a transform or zoom may make it differ from pageSize). */
  function measure(): { left: number; top: number; width: number; height: number } {
    const box = layerRef.current?.getBoundingClientRect()
    return {
      left: box?.left ?? 0,
      top: box?.top ?? 0,
      width: box && box.width > 0 ? box.width : pageSize.width,
      height: box && box.height > 0 ? box.height : pageSize.height,
    }
  }

  /** Place the tool's field centred on a screen point; the field is pulled back inside the page. */
  function placeFromPoint(point: { x: number; y: number }): void {
    if (!tool) return
    const rect = placementRect(tool.type, pointToFraction(point, measure()))
    onPlace(
      newDraftField({
        type: tool.type,
        recipientKey: tool.recipientKey,
        page,
        x: rect.x,
        y: rect.y,
        label: tool.label ?? null,
      })
    )
  }

  function onLayerClick(event: React.MouseEvent<HTMLDivElement>): void {
    if (event.target !== event.currentTarget) return
    if (tool) placeFromPoint({ x: event.clientX, y: event.clientY })
    else onSelect(null)
  }

  function onLayerKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.target !== event.currentTarget || !tool) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const box = measure()
      placeFromPoint({ x: box.left + box.width / 2, y: box.top + box.height / 2 })
    }
  }

  function startDrag(
    event: React.PointerEvent<HTMLElement>,
    field: DraftField,
    mode: DragState['mode'],
    handle: ResizeHandle | null
  ): void {
    if (event.button !== 0) return
    event.stopPropagation()
    onSelect(field.id)
    const box = measure()
    drag.current = {
      mode,
      handle,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      start: field,
      size: { width: box.width, height: box.height },
    }
    // jsdom has no pointer capture; browsers do, and it keeps the drag alive outside the field.
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  function onDragMove(event: React.PointerEvent<HTMLElement>): void {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    const delta = { dx: event.clientX - state.startX, dy: event.clientY - state.startY }
    const rect =
      state.mode === 'move' || !state.handle
        ? moveRect(state.start, delta, state.size, state.start.type)
        : resizeRect(state.start, state.handle, delta, state.size, state.start.type)
    onChange({ ...state.start, ...rect })
  }

  function endDrag(event: React.PointerEvent<HTMLElement>): void {
    if (drag.current?.pointerId === event.pointerId) drag.current = null
  }

  function onFieldKeyDown(event: React.KeyboardEvent<HTMLElement>, field: DraftField): void {
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      onDelete(field.id)
      return
    }
    if (event.key === 'Escape') {
      onSelect(null)
      return
    }
    if (!isNudgeKey(event.key)) return
    event.preventDefault()
    const box = measure()
    const rect = nudgeRect(field, event.key, { large: event.shiftKey, resize: event.altKey }, box, field.type)
    onChange({ ...field, ...rect })
  }

  return (
    <div
      ref={layerRef}
      role="group"
      aria-label={`Page ${page}, placed fields`}
      tabIndex={tool ? 0 : undefined}
      data-testid={`field-canvas-${page}`}
      className={cn('absolute left-0 top-0 touch-manipulation', tool ? 'cursor-crosshair' : 'cursor-default')}
      style={{ width: pageSize.width, height: pageSize.height }}
      onClick={onLayerClick}
      onKeyDown={onLayerKeyDown}
    >
      {pageFields.map((field) => {
        const selected = field.id === selectedId
        const name = fieldAccessibleName(field, recipients)
        const colour = signerColourFor(field.recipientKey, recipients)
        return (
          <div
            key={field.id}
            data-field-id={field.id}
            className={cn('absolute', selected && 'z-10')}
            style={{ left: pct(field.x), top: pct(field.y), width: pct(field.width), height: pct(field.height) }}
            onPointerMove={onDragMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            {/* A drag surface, not a command: pointer down starts a move, arrow keys nudge. A div with the button role keeps it focusable and named. */}
            <div
              role="button"
              tabIndex={0}
              aria-label={name}
              aria-pressed={selected}
              className={cn(
                'block h-full w-full cursor-move touch-none rounded-sm focus-visible:outline-hidden focus-visible:shadow-ring',
                selected && 'ring-2 ring-primary'
              )}
              onPointerDown={(event) => startDrag(event, field, 'move', null)}
              onFocus={() => {
                if (!selected) onSelect(field.id)
              }}
              onKeyDown={(event) => onFieldKeyDown(event, field)}
            >
              <FieldBox field={field} colour={colour} selected={selected} />
            </div>
            {selected ? (
              <>
                {RESIZE_HANDLES.map((handle) => (
                  <span
                    key={handle}
                    aria-hidden="true"
                    data-handle={handle}
                    className={cn(
                      'absolute block h-3 w-3 touch-none rounded-sm border border-primary bg-surface',
                      HANDLE_CLASS[handle]
                    )}
                    onPointerDown={(event) => startDrag(event, field, 'resize', handle)}
                  />
                ))}
                <span className={cn('absolute right-0', field.y < 0.06 ? 'top-full mt-1' : '-top-7')}>
                  <IconButton
                    size="sm"
                    variant="secondary"
                    label={`Remove ${name}`}
                    icon={<Icon name="trash" size={12} />}
                    onClick={() => onDelete(field.id)}
                  />
                </span>
              </>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
