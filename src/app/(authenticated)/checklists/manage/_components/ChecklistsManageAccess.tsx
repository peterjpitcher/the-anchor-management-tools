'use client'

import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { checklistsManageLayout, type ChecklistsManageTab } from '../../_shared/nav'

// False by default, so a page rendered outside the provider hides the super-admin-only tabs.
const ChecklistsSuperAdminContext = createContext(false)

/** Set once in the manage layout from the server's role lookup. */
export function ChecklistsManageAccessProvider({
  isSuperAdmin,
  children,
}: {
  isSuperAdmin: boolean
  children: ReactNode
}): React.JSX.Element {
  return <ChecklistsSuperAdminContext.Provider value={isSuperAdmin}>{children}</ChecklistsSuperAdminContext.Provider>
}

/** The page chrome for a tab, with the tab row this viewer may use. */
export function useChecklistsManageLayout(tab: ChecklistsManageTab): ReturnType<typeof checklistsManageLayout> {
  const isSuperAdmin = useContext(ChecklistsSuperAdminContext)
  return useMemo(() => checklistsManageLayout(tab, isSuperAdmin), [tab, isSuperAdmin])
}
