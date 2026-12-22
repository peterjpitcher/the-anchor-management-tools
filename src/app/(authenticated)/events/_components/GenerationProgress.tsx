'use client'

import { useEffect, useState } from 'react'
import { Spinner } from '@/ds'

export type SeoGenerationPhase = 'checking' | 'drafting'

/**
 * What the AI copy generation is doing, with the seconds it has taken. Mounted only while it runs,
 * so the timer starts at nought each time and its one-second tick re-renders this line alone,
 * not the whole event form.
 */
export function GenerationProgress({ phase }: { phase: SeoGenerationPhase }) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0)

  useEffect(() => {
    const start = Date.now()
    const interval = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - start) / 1000))
    }, 1000)
    return () => clearInterval(interval)
  }, [])

  return (
    <div className="flex items-center gap-2 text-sm text-text-muted">
      <Spinner size="sm" />
      <span>
        {phase === 'checking' && 'Checking event details…'}
        {phase === 'drafting' && 'Drafting SEO copy…'}
        {elapsedSeconds >= 10 && ` (${elapsedSeconds}s)`}
      </span>
      {elapsedSeconds >= 30 && (
        <span className="text-warning-fg">Still working…</span>
      )}
    </div>
  )
}
