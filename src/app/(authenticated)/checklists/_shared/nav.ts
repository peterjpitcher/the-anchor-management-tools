import type { HeaderNavItem } from '@/ds'

/**
 * The Checklists management tab row. Pure module, safe to import from server and client
 * components.
 *
 * Every page under /checklists/manage renders its own PageLayout with this constant as
 * `navItems`, so the active tab comes from the path (longest matching prefix). Weekly Review
 * leads: it is the screen managers open Checklists for, so it is both the first tab and where
 * /checklists/manage redirects to.
 */
export const CHECKLISTS_MANAGE_NAV: HeaderNavItem[] = [
  { label: 'Weekly Review', href: '/checklists/manage/review' },
  { label: 'Today', href: '/checklists/manage/today' },
  { label: 'Insights', href: '/checklists/manage/insights' },
  { label: 'Spot Checks', href: '/checklists/manage/spot-checks' },
  { label: 'Problems', href: '/checklists/manage/problems' },
  { label: 'Todos', href: '/checklists/manage/todos' },
  { label: 'Setup', href: '/checklists/manage/setup' },
]

/**
 * Tabs whose pages and actions are super-admin only (getWeeklyReview, getChecklistInsights,
 * getChecklistProblems re-check the role). Hidden from everyone else, who land on Today.
 */
export const CHECKLISTS_SUPER_ADMIN_ONLY_HREFS: ReadonlySet<string> = new Set([
  '/checklists/manage/review',
  '/checklists/manage/insights',
  '/checklists/manage/problems',
])

/** Where /checklists/manage and the sidebar land: Weekly Review for a super-admin, Today otherwise. */
export function checklistsManageLandingHref(isSuperAdmin: boolean): string {
  return isSuperAdmin ? '/checklists/manage/review' : '/checklists/manage/today'
}

/** The tab row for this user: every tab for a super-admin, without the super-admin-only ones otherwise. */
export function checklistsManageNav(isSuperAdmin: boolean): HeaderNavItem[] {
  return isSuperAdmin
    ? CHECKLISTS_MANAGE_NAV
    : CHECKLISTS_MANAGE_NAV.filter((item) => !(item.href && CHECKLISTS_SUPER_ADMIN_ONLY_HREFS.has(item.href)))
}

/** One key per Checklists management tab, for the page chrome below. */
export type ChecklistsManageTab =
  | 'review'
  | 'today'
  | 'insights'
  | 'spot-checks'
  | 'problems'
  | 'todos'
  | 'setup'

/** Each tab's subtitle: "<Tab>: <what this page is for>", one per tab. */
const CHECKLISTS_MANAGE_SUBTITLES: Record<ChecklistsManageTab, string> = {
  review: 'Weekly Review: every task, day by day, for one week',
  today: "Today: today's checklist and the switches that run it",
  insights: 'Insights: completion and timeliness over a date range',
  'spot-checks': "Spot Checks: today's checks on completed tasks",
  problems: 'Problems: misses, breaches and failed spot checks',
  todos: 'Todos: one-off jobs outside the daily checklists',
  setup: 'Setup: the checklists and the tasks in each',
}

/**
 * The page chrome of one Checklists management tab: the section name the sidebar uses as the
 * title, the tab's own subtitle and the tab row. Every state of the page (loading, error,
 * loaded) spreads the same object, so the header never changes. `isSuperAdmin` defaults to true
 * for the super-admin-only tabs' own pages, which only a super-admin reaches; the other tabs pass
 * the viewer's role so a manager does not see tabs that refuse them.
 */
export function checklistsManageLayout(
  tab: ChecklistsManageTab,
  isSuperAdmin = true,
): {
  title: string
  subtitle: string
  navItems: HeaderNavItem[]
} {
  return {
    title: 'Checklists',
    subtitle: CHECKLISTS_MANAGE_SUBTITLES[tab],
    navItems: checklistsManageNav(isSuperAdmin),
  }
}
