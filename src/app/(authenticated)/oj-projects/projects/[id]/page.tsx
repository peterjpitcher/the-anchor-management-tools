import { getProject, getProjectPaymentHistory } from '@/app/actions/oj-projects/projects'
import { getEntries } from '@/app/actions/oj-projects/entries'
import { getProjectContacts } from '@/app/actions/oj-projects/project-contacts'
import { Alert, PageLayout } from '@/ds'
import { ojProjectDetailLayout } from '../../_shared/nav'
import { ProjectDetailClient } from './_components/ProjectDetailClient'

const PROJECT_ENTRY_LIMIT = 5000

interface PageProps {
  params: Promise<{ id: string }>
}

export default async function OJProjectDetailPage({ params }: PageProps): Promise<React.ReactElement> {
  const { id } = await params

  const [projectRes, entriesRes, contactsRes, paymentsRes] = await Promise.all([
    getProject(id),
    // The page totals are added up from these rows, so ask for far more than
    // any project holds and say so on screen if even that is not all of them.
    getEntries({ projectId: id, limit: PROJECT_ENTRY_LIMIT }),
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
      entriesTotal={'total' in entriesRes ? entriesRes.total : undefined}
      contacts={contactsRes.contacts ?? []}
      payments={paymentsRes.error ? null : paymentsRes}
      entriesError={entriesRes.error}
      contactsError={contactsRes.error}
    />
  )
}
