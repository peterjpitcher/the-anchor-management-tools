import { getProjects } from '@/app/actions/oj-projects/projects'
import { getOJClients } from '@/app/actions/oj-projects/clients'
import { ProjectsClient } from './_components/ProjectsClient'

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

export default async function OJProjectsListPage({ searchParams }: PageProps): Promise<React.ReactElement> {
  // An Edit link (?edit=<id>) can point at an archived project, which the default list leaves
  // out, so load archived projects too when one is asked for.
  const params = await searchParams
  const includeArchived = typeof params.edit === 'string' && params.edit.length > 0

  const [projectsRes, clientsRes] = await Promise.all([
    getProjects({ status: 'all', withDetails: true, includeArchived }),
    getOJClients(),
  ])

  return (
    <ProjectsClient
      initialProjects={projectsRes.projects ?? []}
      clients={clientsRes.clients ?? []}
      loadError={projectsRes.error ?? clientsRes.error}
    />
  )
}
