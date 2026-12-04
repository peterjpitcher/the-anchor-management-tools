import { notFound } from 'next/navigation'
import { Alert, Badge, Card, CardBody, CardHeader, DescriptionList, LinkButton, PageLayout } from '@/ds'
import { getUploadDraft } from '@/app/actions/signing-uploads'
import { getMySavedSignature } from '@/app/actions/signing-upload-signature'
import { UploadWizard } from '@/components/features/signing/uploaded/wizard/UploadWizard'
import { formatDateInLondon } from '@/lib/dateUtils'
import { assertSigningUploadsAdminForPage } from '@/lib/signing/uploads/access'

export const dynamic = 'force-dynamic'

type PageProps = { params: Promise<{ id: string }> }

const BACK = { label: 'Back to Documents to Sign', href: '/documents-to-sign' } as const

/**
 * One draft. Unsent: the preparation wizard. Sent: a read-only summary (Release 2 replaces
 * this branch with the full record view).
 */
export default async function UploadedDocumentPage({ params }: PageProps): Promise<React.JSX.Element> {
  await assertSigningUploadsAdminForPage()
  const { id } = await params

  const result = await getUploadDraft(id)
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
    const signature = await getMySavedSignature()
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

  const day = (iso: string): string => formatDateInLondon(iso, { day: 'numeric', month: 'short', year: 'numeric' })
  return (
    <PageLayout title={draft.title} subtitle="This document has been sent" backButton={BACK} containerSize="lg">
      <Card>
        <CardHeader title="Summary" action={<Badge tone="info">Sent</Badge>} />
        <CardBody>
          <div className="space-y-6">
            <DescriptionList
              items={[
                { key: 'from', label: 'Sent from', value: draft.brand === 'guest' ? 'The Anchor' : 'Orange Jelly' },
                { key: 'pages', label: 'Pages', value: draft.pageCount === null ? null : String(draft.pageCount) },
                {
                  key: 'people',
                  label: 'Signers',
                  value: draft.recipients.map((person) => `${person.name} (${person.email})`).join(', '),
                  span: 2,
                },
                { key: 'changed', label: 'Last changed', value: day(draft.updatedAt) },
              ]}
            />
            <div className="flex flex-wrap gap-2">
              <LinkButton href={`/api/signing/documents/${draft.sentDocumentId}/pdf`} variant="secondary" download>
                Download PDF
              </LinkButton>
              <LinkButton href="/signatures?show=outstanding" variant="ghost">
                See All Signatures
              </LinkButton>
            </div>
          </div>
        </CardBody>
      </Card>
    </PageLayout>
  )
}
