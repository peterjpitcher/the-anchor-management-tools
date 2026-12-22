import { getProject, getProjectPaymentHistory } from '@/app/actions/oj-projects/projects'
import { getEntries } from '@/app/actions/oj-projects/entries'
import { getProjectContacts } from '@/app/actions/oj-projects/project-contacts'
import { Alert, PageLayout } from '@/ds'
import { ojProjectDetailLayout } from '../../_shared/nav'
import { ProjectDetailClient } from './_components/ProjectDetailClient'

/** A page of entries, the most getEntries hands back in one go. */
const ENTRY_PAGE_SIZE = 500
/** A backstop against a runaway loop; far beyond any real project. */
const MAX_ENTRY_PAGES = 20

/**
 * Every entry on the project. The page totals are added up from these rows, so
 * a single capped read (the server returns at most 1,000 rows) would quietly
 * understate them. Pages through instead; if even the backstop is reached, the
 * total still tells the page that the list is cut short.
 */
async function getAllProjectEntries(
  projectId: string
): Promise<{ entries?: any[]; total?: number; error?: string }> {
  const first = await getEntries({ projectId, page: 1, pageSize: ENTRY_PAGE_SIZE })
  if (first.error || !first.entries) return first
  const entries = [...first.entries]
  const total = first.total ?? entries.length
  for (let page = 2; entries.length < total && page <= MAX_ENTRY_PAGES; page++) {
    const next = await getEntries({ projectId, page, pageSize: ENTRY_PAGE_SIZE, withCount: false })
    if (next.error || !next.entries) return { error: next.error || 'Could not load every entry for this project' }
    if (next.entries.length === 0) break
    entries.push(...next.entries)
  }
  return { entries, total }
}

interface PageProps {
  params: Promise<{ id: string }>
}

export default async function OJProjectDetailPage({ params }: PageProps): Promise<React.ReactElement> {
  const { id } = await params

  const [projectRes, entriesRes, contactsRes, paymentsRes] = await Promise.all([
    getProject(id),
    getAllProjectEntries(id),
    getProjectContacts(id),
    getProjectPaymentHistory(id),
  ])

  // Without the project there is no name to show, so the header says "Project" and keeps the
  // way back.
  if (projectRes.error || !projectRes.project) {
    return (
      <PageLayout {...ojProjectDetailLayout('Project')}>
        <Alert tone="danger" title="Project not found">
          {projectRes.error || 'The project you are looking for does not exist.'}
        </Alert>
      </PageLayout>
    )
  }

  return (
    <ProjectDetailClient
      project={projectRes.project}
      entries={entriesRes.entries ?? []}
      entriesTotal={entriesRes.total}
      contacts={contactsRes.contacts ?? []}
      payments={paymentsRes.error ? null : paymentsRes}
      entriesError={entriesRes.error}
      contactsError={contactsRes.error}
    />
  )
}
