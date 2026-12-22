import { notFound } from 'next/navigation'
import { Alert, PageLayout } from '@/ds'
import { getUploadDraft } from '@/app/actions/signing-uploads'
import { getMySavedSignature } from '@/app/actions/signing-upload-signature'
import { getUploadedDocumentRecord } from '@/app/actions/signing-upload-manage'
import { UploadedDocumentRecord } from '@/components/features/signing/uploaded/UploadedDocumentRecord'
import { UploadWizard } from '@/components/features/signing/uploaded/wizard/UploadWizard'
import { assertSigningUploadsAdminForPage } from '@/lib/signing/uploads/access'

export const dynamic = 'force-dynamic'

type PageProps = { params: Promise<{ id: string }> }

const BACK = { label: 'Back to Documents to Sign', href: '/documents-to-sign' } as const

/**
 * One draft. Unsent: the preparation wizard. Sent: the record view (status, people, trail,
 * downloads, withdraw, new version).
 */
export default async function UploadedDocumentPage({ params }: PageProps): Promise<React.JSX.Element> {
  await assertSigningUploadsAdminForPage()
  const { id } = await params

  // The draft and the saved signature are independent, so they load together. The signature is
  // only used by the wizard (an unsent draft); for a sent one the answer is simply not used.
  const [result, signature] = await Promise.all([getUploadDraft(id), getMySavedSignature()])
  const draft = result.data
  if (!draft) {
    // Decided by the code the server returns, never by its wording.
    if (result.code !== 'not_found') {
      return (
        <PageLayout title="Document" backButton={BACK} containerSize="md">
          <Alert tone="danger" title="The document could not be loaded">
            {result.error ?? 'Something went wrong on our side. Please try again.'}
          </Alert>
        </PageLayout>
      )
    }
    notFound()
  }

  if (!draft.sentDocumentId) {
    return (
      <PageLayout title={draft.title} subtitle="Prepare the document for signing" backButton={BACK}>
        {signature.error ? (
          <div className="mb-6">
            <Alert tone="warning" title="Your saved signature could not be checked">
              {signature.error}
            </Alert>
          </div>
        ) : null}
        <UploadWizard draft={draft} ownerHasSavedSignature={signature.data?.hasSignature === true} />
      </PageLayout>
    )
  }

  const recordResult = await getUploadedDocumentRecord(draft.id)
  if (!recordResult.data) {
    return (
      <PageLayout title={draft.title} backButton={BACK} containerSize="lg">
        <Alert tone="danger" title="The record could not be loaded">
          {recordResult.error ?? 'Something went wrong on our side. Please try again.'}
        </Alert>
      </PageLayout>
    )
  }

  return (
    <PageLayout title={draft.title} subtitle="This document has been sent" backButton={BACK} containerSize="lg">
      <UploadedDocumentRecord record={recordResult.data} />
    </PageLayout>
  )
}
