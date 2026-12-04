import { notFound, redirect } from 'next/navigation'
import { Alert, PageLayout } from '@/ds'
import { listUploadDrafts } from '@/app/actions/signing-uploads'
import { assertSigningUploadsAdminForPage } from '@/lib/signing/uploads/access'
import type { UploadListFilter, UploadListRow } from '@/lib/signing/uploads/types'

export const dynamic = 'force-dynamic'

type PageProps = { params: Promise<{ seriesId: string }> }

const FILTERS: UploadListFilter[] = ['drafts', 'out', 'completed', 'closed']

/**
 * A document's subject is its series, but the page needs a draft id. This finds the newest
 * version in the series and goes there, so a version 2 record never opens the version 1 page.
 */
export default async function UploadSeriesPage({ params }: PageProps): Promise<React.JSX.Element> {
  await assertSigningUploadsAdminForPage()
  const { seriesId } = await params

  const results = await Promise.all(FILTERS.map((filter) => listUploadDrafts(filter)))
  const inSeries: UploadListRow[] = results
    .flatMap((result) => result.data?.rows ?? [])
    .filter((row) => row.seriesId === seriesId)

  if (inSeries.length === 0) {
    // A failed read must never look like a missing document.
    const failure = results.find((result) => result.error)
    if (failure) {
      return (
        <PageLayout
          title="Document"
          backButton={{ label: 'Back to Documents to Sign', href: '/documents-to-sign' }}
          containerSize="md"
        >
          <Alert tone="danger" title="The document could not be loaded">
            {failure.error}
          </Alert>
        </PageLayout>
      )
    }
    notFound()
  }

  const newest = [...inSeries].sort(
    (a, b) => b.version - a.version || b.updatedAt.localeCompare(a.updatedAt)
  )[0]
  redirect(`/documents-to-sign/${newest.draftId}`)
}
