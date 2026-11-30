'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

export const PERFORMANCE_REFRESH_MS = 60_000

/**
 * Re-reads the till every minute while the page is on screen, by asking the server page to
 * render again. A hidden tab does not poll; coming back to it refreshes at once.
 */
export function PerformanceRefresher(): null {
  const router = useRouter()

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null

    const stop = () => {
      if (timer !== null) clearInterval(timer)
      timer = null
    }
    const start = () => {
      stop()
      timer = setInterval(() => router.refresh(), PERFORMANCE_REFRESH_MS)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        router.refresh()
        start()
      } else {
        stop()
      }
    }

    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [router])

  return null
}
