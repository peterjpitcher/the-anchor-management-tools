'use client'

import { useEffect, useRef } from 'react'

/**
 * Lets another block on the customer page (the Email Customer dialog in the header) ask the
 * message thread to reload, without lifting the thread's state up to the page. The header and
 * the body are separate client islands under a server page, so a window event joins them.
 */
const THREAD_REFRESH_EVENT = 'customer-thread:refresh'

export function requestThreadRefresh(customerId: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<string>(THREAD_REFRESH_EVENT, { detail: customerId }))
}

export function useThreadRefreshListener(customerId: string, onRefresh: () => void): void {
  const callback = useRef(onRefresh)
  useEffect(() => {
    callback.current = onRefresh
  }, [onRefresh])

  useEffect(() => {
    function handle(event: Event) {
      if ((event as CustomEvent<string>).detail === customerId) callback.current()
    }
    window.addEventListener(THREAD_REFRESH_EVENT, handle)
    return () => window.removeEventListener(THREAD_REFRESH_EVENT, handle)
  }, [customerId])
}
