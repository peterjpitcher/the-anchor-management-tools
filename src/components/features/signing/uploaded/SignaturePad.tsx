'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { SIGNATURE_IMAGE_MAX_HEIGHT, SIGNATURE_IMAGE_MAX_WIDTH } from '@/lib/signing/uploads/limits'
import { cn } from '@/lib/utils'
import type { ChromeButtonProps, ChromeClasses } from './signing-chrome'
import type { ComponentType } from 'react'

/**
 * A drawing surface for a signature, for a finger or a mouse. No dependency.
 *
 * - Pointer events cover touch, pen and mouse alike. `touch-action: none` (the `touch-none`
 *   class) and `preventDefault` on the pointer events stop the page scrolling under the finger
 *   while someone draws.
 * - The strokes are kept as lists of points, so "is anything drawn" and the trimmed export need
 *   no pixels. The export is a PNG with a transparent background, cut to the ink with a small
 *   margin and scaled to sit inside the signature image limits.
 * - An empty or tiny scribble cannot be used: the button stays disabled and the export is refused.
 */

export interface PadPoint {
  x: number
  y: number
}
export type PadStroke = PadPoint[]

/** A drawing smaller than this in both directions is a tap or a dot, not a signature. */
export const MIN_DRAWN_SIZE_PX = 8
const MARGIN_PX = 6
const LINE_WIDTH_PX = 2.5
const MAX_EXPORT_SCALE = 2

export interface PadBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

/** The box around all the ink, or null when nothing has been drawn. */
export function strokesBounds(strokes: PadStroke[]): PadBounds | null {
  let bounds: PadBounds | null = null
  for (const stroke of strokes) {
    for (const point of stroke) {
      if (!bounds) bounds = { minX: point.x, minY: point.y, maxX: point.x, maxY: point.y }
      else {
        bounds.minX = Math.min(bounds.minX, point.x)
        bounds.minY = Math.min(bounds.minY, point.y)
        bounds.maxX = Math.max(bounds.maxX, point.x)
        bounds.maxY = Math.max(bounds.maxY, point.y)
      }
    }
  }
  return bounds
}

/** True when there is enough ink to be a signature. */
export function isDrawnEnough(strokes: PadStroke[]): boolean {
  const bounds = strokesBounds(strokes)
  if (!bounds) return false
  return bounds.maxX - bounds.minX >= MIN_DRAWN_SIZE_PX || bounds.maxY - bounds.minY >= MIN_DRAWN_SIZE_PX
}

function paint(
  context: CanvasRenderingContext2D,
  strokes: PadStroke[],
  options: { offsetX: number; offsetY: number; scale: number; color: string }
): void {
  context.strokeStyle = options.color
  context.fillStyle = options.color
  context.lineWidth = LINE_WIDTH_PX * options.scale
  context.lineCap = 'round'
  context.lineJoin = 'round'
  for (const stroke of strokes) {
    const [first, ...rest] = stroke
    if (!first) continue
    const toX = (x: number): number => (x - options.offsetX) * options.scale
    const toY = (y: number): number => (y - options.offsetY) * options.scale
    if (rest.length === 0) {
      context.beginPath()
      context.arc(toX(first.x), toY(first.y), (LINE_WIDTH_PX * options.scale) / 2, 0, Math.PI * 2)
      context.fill()
      continue
    }
    context.beginPath()
    context.moveTo(toX(first.x), toY(first.y))
    for (const point of rest) context.lineTo(toX(point.x), toY(point.y))
    context.stroke()
  }
}

/**
 * The drawing as a transparent PNG data URL, cut to the ink, or null when there is not enough ink
 * (or the browser cannot make the image).
 */
export function exportStrokesToPng(strokes: PadStroke[], color: string): string | null {
  const bounds = strokesBounds(strokes)
  if (!bounds || !isDrawnEnough(strokes)) return null
  const minX = bounds.minX - MARGIN_PX
  const minY = bounds.minY - MARGIN_PX
  const width = bounds.maxX - bounds.minX + MARGIN_PX * 2
  const height = bounds.maxY - bounds.minY + MARGIN_PX * 2
  const scale = Math.min(MAX_EXPORT_SCALE, SIGNATURE_IMAGE_MAX_WIDTH / width, SIGNATURE_IMAGE_MAX_HEIGHT / height)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.ceil(width * scale))
  canvas.height = Math.max(1, Math.ceil(height * scale))
  const context = canvas.getContext('2d')
  if (!context) return null
  paint(context, strokes, { offsetX: minX, offsetY: minY, scale, color })
  const dataUrl = canvas.toDataURL('image/png')
  return dataUrl.startsWith('data:image/png') ? dataUrl : null
}

export interface SignaturePadProps {
  Button: ComponentType<ChromeButtonProps>
  classes: Pick<ChromeClasses, 'pad' | 'ink'>
  /** Called with the PNG when the person confirms the drawing. */
  onUse: (dataUrl: string) => void
  /** True while the drawing is being sent. */
  busy?: boolean
  labels: { clear: string; undo: string; use: string }
}

function pointFrom(event: React.PointerEvent<HTMLCanvasElement>): PadPoint {
  const rect = event.currentTarget.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 }
}

export function SignaturePad({ Button, classes, onUse, busy = false, labels }: SignaturePadProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const strokesRef = useRef<PadStroke[]>([])
  const currentRef = useRef<PadStroke | null>(null)
  const [strokeCount, setStrokeCount] = useState(0)
  const [enough, setEnough] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const inkColor = useCallback((): string => {
    const canvas = canvasRef.current
    return (canvas && typeof getComputedStyle === 'function' ? getComputedStyle(canvas).color : '') || 'black'
  }, [])

  const redraw = useCallback((): void => {
    const canvas = canvasRef.current
    const context = canvas?.getContext?.('2d')
    if (!canvas || !context) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    const ratio = canvas.clientWidth > 0 ? canvas.width / canvas.clientWidth : 1
    const all = currentRef.current ? [...strokesRef.current, currentRef.current] : strokesRef.current
    paint(context, all, { offsetX: 0, offsetY: 0, scale: ratio, color: inkColor() })
  }, [inkColor])

  // Match the drawing resolution to the size on screen, and keep the ink when the width changes.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    function fit(): void {
      if (!canvas) return
      const ratio = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      if (width > 0 && height > 0) {
        canvas.width = Math.round(width * ratio)
        canvas.height = Math.round(height * ratio)
        redraw()
      }
    }
    fit()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(fit)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [redraw])

  function refresh(): void {
    setStrokeCount(strokesRef.current.length)
    setEnough(isDrawnEnough(strokesRef.current))
    setProblem(null)
  }

  function onPointerDown(event: React.PointerEvent<HTMLCanvasElement>): void {
    if (busy) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    currentRef.current = [pointFrom(event)]
    redraw()
  }

  function onPointerMove(event: React.PointerEvent<HTMLCanvasElement>): void {
    if (!currentRef.current) return
    event.preventDefault()
    currentRef.current.push(pointFrom(event))
    redraw()
  }

  function onPointerEnd(event: React.PointerEvent<HTMLCanvasElement>): void {
    const stroke = currentRef.current
    if (!stroke) return
    event.preventDefault()
    currentRef.current = null
    strokesRef.current = [...strokesRef.current, stroke]
    redraw()
    refresh()
  }

  function clear(): void {
    strokesRef.current = []
    currentRef.current = null
    redraw()
    refresh()
  }

  function undo(): void {
    strokesRef.current = strokesRef.current.slice(0, -1)
    redraw()
    refresh()
  }

  function use(): void {
    if (busy) return
    const png = exportStrokesToPng(strokesRef.current, inkColor())
    if (!png) {
      setProblem(
        isDrawnEnough(strokesRef.current)
          ? 'Your browser could not make a picture of your drawing. Please try again, or choose another way to sign.'
          : 'Please draw your signature first.'
      )
      return
    }
    onUse(png)
  }

  return (
    <div className="flex flex-col gap-2">
      <canvas
        ref={canvasRef}
        aria-label="Drawing area for your signature. Use a finger or a mouse. If you cannot draw, choose another way to sign."
        role="img"
        className={cn('block h-40 w-full touch-none rounded-sm border-2 border-dashed', classes.pad, classes.ink)}
        style={{ touchAction: 'none' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={clear} disabled={busy || strokeCount === 0}>
          {labels.clear}
        </Button>
        <Button variant="secondary" onClick={undo} disabled={busy || strokeCount === 0}>
          {labels.undo}
        </Button>
        <Button variant="primary" onClick={use} disabled={!enough || busy} loading={busy}>
          {labels.use}
        </Button>
      </div>
      {problem ? (
        <p role="alert" className="text-sm">
          {problem}
        </p>
      ) : null}
    </div>
  )
}
