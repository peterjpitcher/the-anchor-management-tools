import { notFound, redirect } from 'next/navigation'
import { Alert, PageLayout } from '@/ds'
import { getNewestUploadDraftInSeries } from '@/app/actions/signing-uploads'
import { assertSigningUploadsAdminForPage } from '@/lib/signing/uploads/access'

export const dynamic = 'force-dynamic'

type PageProps = { params: Promise<{ seriesId: string }> }

/**
 * A document's subject is its series, but the page needs a draft id. This asks the server for the
 * newest version in the series and goes there, so a version 2 record never opens the version 1 page.
 */
export default async function UploadSeriesPage({ params }: PageProps): Promise<React.JSX.Element> {
  await assertSigningUploadsAdminForPage()
  const { seriesId } = await params

  const result = await getNewestUploadDraftInSeries(seriesId)
  if (result.data) redirect(`/documents-to-sign/${result.data.draftId}`)

  // Only a series the server says does not exist is "not found". A failed read must never look
  // like a missing document.
  if (result.code === 'not_found') notFound()
  return (
    <PageLayout
      title="Document"
      backButton={{ label: 'Back to Documents to Sign', href: '/documents-to-sign' }}
      containerSize="md"
    >
      <Alert tone="danger" title="The document could not be loaded">
        {result.error ?? 'Something went wrong on our side. Please try again.'}
      </Alert>
    </PageLayout>
  )
}
