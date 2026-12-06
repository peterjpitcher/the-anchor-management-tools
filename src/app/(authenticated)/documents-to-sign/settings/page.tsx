import { PageLayout } from '@/ds'
import { SavedSignatureSettings } from '@/components/features/signing/uploaded/SavedSignatureSettings'
import { assertSigningUploadsAdminForPage } from '@/lib/signing/uploads/access'

export const dynamic = 'force-dynamic'

export default async function DocumentsToSignSettingsPage(): Promise<React.JSX.Element> {
  await assertSigningUploadsAdminForPage()

  return (
    <PageLayout
      title="Signing Settings"
      subtitle="Your saved signature, used when you sign your own part of a document"
      backButton={{ label: 'Back to Documents to Sign', href: '/documents-to-sign' }}
      containerSize="md"
    >
      <SavedSignatureSettings />
    </PageLayout>
  )
}
