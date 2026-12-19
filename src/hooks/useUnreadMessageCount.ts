import { useEffect, useState } from 'react'

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

type UnreadCountResponse = {
  badge?: number
}

/**
 * Polls the unread message count API and keeps the value in sync.
 *
 * Polling stops while the tab is hidden and resumes with an immediate refresh when it comes back,
 * as useOutstandingCounts does: a tab left open all night otherwise kept reading the inbox for a
 * badge nobody could see. This is the only thing that updates the badge; the message actions no
 * longer re-render the whole layout for it.
 *
 * @param intervalMs polling interval in milliseconds (defaults to 60 seconds)
 */
export function useUnreadMessageCount(intervalMs = 60_000): number {
  const [unreadCount, setUnreadCount] = useState(0)

  useEffect(() => {
    let isMounted = true
    let controller: AbortController | null = null

    async function fetchUnreadCount() {
      controller?.abort()
      controller = new AbortController()

      const shouldSkip =
        process.env.NODE_ENV === 'test' ||
        typeof window === 'undefined' ||
        !window.location?.origin ||
        window.location.origin === 'about:blank'

      if (shouldSkip) {
        return
      }

      try {
        const endpoint = new URL('/api/messages/unread-count', window.location.origin).toString()
        const response = await fetch(endpoint, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })

        if (!response.ok) {
          throw new Error(`Request failed with status ${response.status}`)
        }

        const data: UnreadCountResponse = await response.json()
        if (!isMounted) return

        const badge = Number(data?.badge ?? 0)
        setUnreadCount(Number.isFinite(badge) ? badge : 0)
      } catch (error) {
        if (isAbortError(error) || !isMounted) {
          return
        }
        console.error('Failed to fetch unread message count:', error)
        setUnreadCount(0)
      }
    }

    let interval: number | null = null

    function stopPolling() {
      if (interval != null) {
        window.clearInterval(interval)
        interval = null
      }
    }

    function startPolling() {
      stopPolling()
      interval = window.setInterval(fetchUnreadCount, intervalMs)
    }

    function handleVisibilityChange() {
      if (document.visibilityState === 'hidden') {
        stopPolling()
        return
      }
      // Back in view: show the current count straight away, then resume the regular cadence.
      void fetchUnreadCount()
      startPolling()
    }

    void fetchUnreadCount()
    if (document.visibilityState === 'visible') {
      startPolling()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      isMounted = false
      controller?.abort()
      stopPolling()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [intervalMs])

  return unreadCount
}
