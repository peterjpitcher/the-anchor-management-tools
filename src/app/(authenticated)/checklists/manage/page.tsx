import { redirect } from 'next/navigation'
import { checklistsManageLandingHref } from '../_shared/nav'
import { viewerIsChecklistsSuperAdmin } from './_lib/viewer-is-super-admin'

// Weekly review is the landing tab for a super-admin: it is the screen they open Checklists for.
// It is super-admin only, so everyone else lands on Today. Setup lives at /checklists/manage/setup.
export default async function ChecklistsManageIndexPage() {
  redirect(checklistsManageLandingHref(await viewerIsChecklistsSuperAdmin()))
}
