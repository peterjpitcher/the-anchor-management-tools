'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/** What a save attempt reports back. `stale` means someone else changed the draft first. */
export interface SaveOutcome {
  ok: boolean
  stale?: boolean
  error?: string
}

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'

export const SAVE_DELAY_MS = 800
const GENERIC_SAVE_ERROR = 'Your changes could not be saved. Check your connection and try again.'

interface UseDraftSaveOptions<T> {
  /** The working copy on screen. A new reference means it changed. */
  value: T
  /** False holds the save back (for example while a person's email is still half typed). */
  enabled?: boolean
  /** Saves one value. Must resolve, never throw: a thrown error is shown as a failed save. */
  save: (value: T) => Promise<SaveOutcome>
  delayMs?: number
}

export interface DraftSave<T> {
  status: SaveStatus
  error: string | null
  /** True when the screen holds changes the server does not have yet. */
  dirty: boolean
  /** Try the failed save again now. */
  retry: () => Promise<boolean>
  /** Save anything outstanding now. Resolves true when nothing is left unsaved. */
  flush: () => Promise<boolean>
  /** The server's copy replaced the one on screen: treat `value` as saved, so it is not saved back. */
  markSaved: (value: T) => void
}

/**
 * Saves a working copy a short while after it stops changing and says so ("Saving", "Saved").
 * A failed save never drops the edits: the value stays on screen, the status turns to `error`
 * with the reason, and the next edit or a press of Try Again saves it again.
 */
export function useDraftSave<T>({ value, enabled = true, save, delayMs = SAVE_DELAY_MS }: UseDraftSaveOptions<T>): DraftSave<T> {
  const [status, setStatus] = useState<SaveStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  // Bumped after a successful save so edits made while it ran are noticed and saved in turn.
  const [settledCount, setSettledCount] = useState(0)

  const savedRef = useRef<T>(value)
  const latestRef = useRef<T>(value)
  const saveRef = useRef(save)
  const inFlightRef = useRef<Promise<boolean> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    latestRef.current = value
    saveRef.current = save
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const run = useCallback(async (): Promise<boolean> => {
    // One save at a time: wait for the one running, then see whether more is left to do.
    while (inFlightRef.current) {
      await inFlightRef.current
    }
    const toSave = latestRef.current
    if (toSave === savedRef.current) return true

    if (mountedRef.current) setStatus('saving')
    const attempt = (async (): Promise<boolean> => {
      try {
        const outcome = await saveRef.current(toSave)
        if (outcome.ok) {
          savedRef.current = toSave
          if (mountedRef.current) {
            setStatus('saved')
            setError(null)
            setSettledCount((count) => count + 1)
          }
          return true
        }
        if (mountedRef.current) {
          setStatus('error')
          setError(outcome.error?.trim() ? outcome.error : GENERIC_SAVE_ERROR)
        }
        return false
      } catch {
        if (mountedRef.current) {
          setStatus('error')
          setError(GENERIC_SAVE_ERROR)
        }
        return false
      }
    })()
    inFlightRef.current = attempt
    const result = await attempt
    inFlightRef.current = null
    // Edits made while this save ran still need saving; report them as unsaved.
    return result && latestRef.current === savedRef.current
  }, [])

  const dirty = value !== savedRef.current

  useEffect(() => {
    if (!enabled) return
    if (value === savedRef.current) return
    const timer = setTimeout(() => {
      void run()
    }, delayMs)
    return () => clearTimeout(timer)
    // settledCount re-runs this after a save so edits made during it are picked up.
  }, [value, enabled, delayMs, run, settledCount])

  const markSaved = useCallback((next: T) => {
    savedRef.current = next
    latestRef.current = next
    setStatus('idle')
    setError(null)
  }, [])

  return { status, error, dirty, retry: run, flush: run, markSaved }
}
