import { Alert, Card, CardBody, CardHeader, Empty, LinkButton, PageLayout } from '@/ds'
import { listUploadDrafts } from '@/app/actions/signing-uploads'
import { UploadList } from '@/components/features/signing/uploaded/UploadList'
import { assertSigningUploadsAdminForPage } from '@/lib/signing/uploads/access'
import { UPLOAD_LIST_FILTERS } from './_shared/list-ui'

export const dynamic = 'force-dynamic'

type PageProps = { searchParams: Promise<{ show?: string }> }

/**
 * Documents to Sign: every PDF the owner has uploaded, from draft to finished. Super admins
 * only. The check runs here on the server; hiding the menu entry is never the boundary.
 */
export default async function DocumentsToSignPage({ searchParams }: PageProps): Promise<React.JSX.Element> {
  await assertSigningUploadsAdminForPage()
  const { show } = await searchParams
  const tab = UPLOAD_LIST_FILTERS.find((option) => option.value === show) ?? UPLOAD_LIST_FILTERS[0]
  const result = await listUploadDrafts(tab.filter)
  const rows = result.data?.rows ?? []

  return (
    <PageLayout
      title="Documents to Sign"
      subtitle="Upload a PDF, place the fields and send it to be signed"
      headerActions={
        <>
          <LinkButton href="/documents-to-sign/settings" variant="secondary">
            Settings
          </LinkButton>
          <LinkButton href="/documents-to-sign/new" variant="primary">
            New Document
          </LinkButton>
        </>
      }
      navItems={UPLOAD_LIST_FILTERS.map((option) => ({
        label: option.label,
        href: `/documents-to-sign?show=${option.value}`,
        // The tab row matches on the path alone, and these differ only by query.
        active: option.value === tab.value,
      }))}
    >
      <div className="space-y-6">
        {result.error ? (
          <Alert tone="danger" title="The documents could not be loaded">
            {result.error}
          </Alert>
        ) : null}
        {result.data?.truncated ? (
          <Alert tone="info">Showing the most recent 100. Older documents are not listed here.</Alert>
        ) : null}

        {result.error ? null : (
          <Card>
            <CardHeader title={tab.label} />
            <CardBody>
              {rows.length === 0 ? <Empty title={tab.empty} size="sm" /> : <UploadList rows={rows} />}
            </CardBody>
          </Card>
        )}
      </div>
    </PageLayout>
  )
}
