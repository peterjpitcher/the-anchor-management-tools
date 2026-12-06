'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { boxPadding, fitTextSize } from '@/lib/signing/uploads/fit'
import { cn } from '@/lib/utils'

/**
 * Text and pictures that fill a box on the signer's page by the same rules the stamped PDF uses
 * (src/lib/signing/uploads/fit.ts): nothing is cut off mid-word where it could fit smaller. Each
 * draws inside its parent, which must be positioned (the box on the document is).
 */

/** The size of an element's content box, kept up to date. 0 x 0 until it has been measured (jsdom never does). */
export function useElementSize(ref: React.RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = (): void => {
      const width = element.clientWidth
      const height = element.clientHeight
      setSize((previous) => (previous.width === width && previous.height === height ? previous : { width, height }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return size
}

/** Changes whenever a web font finishes loading, so text is measured again in its real face. */
function useFontsVersion(): number {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    if (!fonts) return
    let live = true
    const bump = (): void => {
      if (live) setVersion((value) => value + 1)
    }
    void fonts.ready.then(bump)
    fonts.addEventListener?.('loadingdone', bump)
    return () => {
      live = false
      fonts.removeEventListener?.('loadingdone', bump)
    }
  }, [])
  return version
}

/** The reference size the hidden ruler is set at; width scales linearly with font size. */
const RULER_SIZE = 100

export interface FittedTextProps {
  text: string
  /** Classes for the text itself (its face and weight). */
  className?: string
  /** What the text may take of the box's height. */
  heightFraction: number
  maxSize?: number
  /** Below this the text is cut with an ellipsis rather than shrunk further. 0 for never cut. */
  minSize?: number
  /** One line's height as a multiple of the font size. */
  lineHeight: number | 'normal'
  /** The line's height at size 1, for the fit. Defaults to `lineHeight` (1.2 for 'normal'). */
  lineHeightPerUnit?: number
  testId?: string
  /** Cut what still does not fit with an ellipsis. Off for a signature, which only ever shrinks. */
  clip?: boolean
  align?: 'start' | 'center'
}

export function FittedText({
  text,
  className,
  heightFraction,
  maxSize,
  minSize = 0,
  lineHeight,
  lineHeightPerUnit,
  testId,
  clip = true,
  align = 'start',
}: FittedTextProps): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)
  const rulerRef = useRef<HTMLSpanElement>(null)
  const box = useElementSize(boxRef)
  const fontsVersion = useFontsVersion()
  const [widthPerUnit, setWidthPerUnit] = useState(0)

  useLayoutEffect(() => {
    const ruler = rulerRef.current
    if (!ruler) return
    const width = ruler.getBoundingClientRect().width
    setWidthPerUnit(width > 0 ? width / RULER_SIZE : 0)
  }, [text, className, fontsVersion])

  const measured = box.width > 0 && box.height > 0
  const size = measured
    ? fitTextSize({
        boxWidth: box.width,
        boxHeight: box.height,
        widthPerUnit,
        lineHeightPerUnit: lineHeightPerUnit ?? (lineHeight === 'normal' ? 1.2 : lineHeight),
        heightFraction,
        maxSize,
        minSize,
      })
    : null
  const padding = measured ? boxPadding(box.width, box.height) : 0

  return (
    <div
      ref={boxRef}
      className={cn('absolute inset-0 flex items-center', clip && 'overflow-hidden', align === 'center' ? 'justify-center' : 'justify-start')}
      style={{ paddingInline: padding }}
    >
      <span
        aria-hidden="true"
        ref={rulerRef}
        data-text={text}
        // The text is drawn by the browser from data-text, so the ruler adds nothing to the page's text.
        className={cn("pointer-events-none invisible absolute whitespace-nowrap before:content-[attr(data-text)]", className)}
        style={{ fontSize: RULER_SIZE, lineHeight }}
      />
      <span
        data-testid={testId}
        className={cn('block max-w-full whitespace-nowrap', clip && 'overflow-hidden text-ellipsis', className)}
        style={size === null ? undefined : { fontSize: size, lineHeight }}
      >
        {text}
      </span>
    </div>
  )
}

/** A picture contained in its box (kept in shape), filling it less the same padding the stamp leaves. */
export function FittedImage({ src, alt }: { src: string; alt: string }): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)
  const box = useElementSize(boxRef)
  const padding = box.width > 0 && box.height > 0 ? boxPadding(box.width, box.height) : 0
  return (
    <div ref={boxRef} className="absolute inset-0">
      <img src={src} alt={alt} className="block h-full w-full object-contain" style={{ padding }} />
    </div>
  )
}
