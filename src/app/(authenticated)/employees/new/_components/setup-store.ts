'use client'

import { useCallback, useState, type MutableRefObject } from 'react'
import type { EmployeeSetupState } from '@/lib/employees/new-employee-setup'

/** The whole form, held in a ref by the page and read only when it saves. */
export type SetupStore = MutableRefObject<EmployeeSetupState>

export interface SetupSectionProps {
  store: SetupStore
  /** Tells the page something changed, for the unsaved-changes guard. */
  onChange: () => void
}

/**
 * One section's slice of the form. The section keeps its own state, so a keystroke re-renders
 * that section only, and writes each change through to the page's store. A section that is
 * unmounted (its tab closed) starts again from the store when it comes back.
 */
export function useSetupSlice<K extends keyof EmployeeSetupState>(
  store: SetupStore,
  key: K,
  onChange: () => void
): [EmployeeSetupState[K], <F extends keyof EmployeeSetupState[K]>(field: F, value: EmployeeSetupState[K][F]) => void] {
  const [slice, setSlice] = useState<EmployeeSetupState[K]>(() => store.current[key])

  const update = useCallback(
    <F extends keyof EmployeeSetupState[K]>(field: F, value: EmployeeSetupState[K][F]) => {
      const next = { ...store.current[key], [field]: value } as EmployeeSetupState[K]
      store.current = { ...store.current, [key]: next }
      setSlice(next)
      onChange()
    },
    [store, key, onChange]
  )

  return [slice, update]
}
