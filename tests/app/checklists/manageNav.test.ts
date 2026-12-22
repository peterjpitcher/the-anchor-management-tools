import { describe, expect, it } from 'vitest'
import {
  CHECKLISTS_MANAGE_NAV,
  checklistsManageLandingHref,
  checklistsManageLayout,
  checklistsManageNav,
} from '@/app/(authenticated)/checklists/_shared/nav'

describe('checklists management tabs', () => {
  it('shows a super-admin every tab', () => {
    expect(checklistsManageNav(true)).toEqual(CHECKLISTS_MANAGE_NAV)
  })

  it('hides Weekly Review, Insights and Problems from everyone else, whose actions refuse them', () => {
    expect(checklistsManageNav(false).map((item) => item.label)).toEqual([
      'Today',
      'Spot Checks',
      'Todos',
      'Setup',
    ])
    expect(checklistsManageLayout('today', false).navItems).toEqual(checklistsManageNav(false))
  })

  it('lands a super-admin on Weekly Review and everyone else on Today', () => {
    expect(checklistsManageLandingHref(true)).toBe('/checklists/manage/review')
    expect(checklistsManageLandingHref(false)).toBe('/checklists/manage/today')
  })
})
