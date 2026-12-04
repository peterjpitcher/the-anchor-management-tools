import { redirect } from 'next/navigation'
import { Alert, Field, FormFooter, FormSubmitButton, Input, LinkButton, PageLayout, Select } from '@/ds'
import { createUploadDraft } from '@/app/actions/signing-uploads'
import { assertSigningUploadsAdminForPage } from '@/lib/signing/uploads/access'
import { SIGNING_BRANDS, type SigningBrand } from '@/lib/signing/types'

export const dynamic = 'force-dynamic'

type PageProps = { searchParams: Promise<{ problem?: string }> }

const MAX_TITLE_LENGTH = 200

/** Fixed wording only: nothing from the address bar is ever shown as text. */
const PROBLEMS: Record<string, string> = {
  title: 'Give the document a title.',
  title_long: `Keep the title under ${MAX_TITLE_LENGTH} characters.`,
  brand: 'Choose which business the document is sent from.',
  failed: 'The document could not be started. Please try again.',
}

function isBrand(value: string): value is SigningBrand {
  return (SIGNING_BRANDS as readonly string[]).includes(value)
}

async function startDocument(formData: FormData): Promise<void> {
  'use server'
  const title = String(formData.get('title') ?? '').trim()
  const brand = String(formData.get('brand') ?? '')
  if (!title) redirect('/documents-to-sign/new?problem=title')
  if (title.length > MAX_TITLE_LENGTH) redirect('/documents-to-sign/new?problem=title_long')
  if (!isBrand(brand)) redirect('/documents-to-sign/new?problem=brand')

  const result = await createUploadDraft({ title, brand })
  const draftId = result.data?.draftId
  if (result.error || !draftId) redirect('/documents-to-sign/new?problem=failed')
  redirect(`/documents-to-sign/${draftId}`)
}

/** Step zero: a title and a business, then the draft exists and the wizard takes over. */
export default async function NewUploadedDocumentPage({ searchParams }: PageProps): Promise<React.JSX.Element> {
  await assertSigningUploadsAdminForPage()
  const { problem } = await searchParams
  const problemText = problem ? PROBLEMS[problem] : undefined

  return (
    <PageLayout
      title="New Document"
      subtitle="Give it a title. You will upload the PDF next"
      backButton={{ label: 'Back to Documents to Sign', href: '/documents-to-sign' }}
      containerSize="md"
    >
      <form action={startDocument} className="space-y-6">
        <Alert tone="info">
          This is for ordinary agreements and forms. It is not for deeds, wills or anything that needs a witness.
        </Alert>
        {problemText ? <Alert tone="danger">{problemText}</Alert> : null}

        <Field label="Title" required hint="Signers see this in the email and on the page.">
          <Input name="title" required maxLength={MAX_TITLE_LENGTH} autoComplete="off" />
        </Field>

        <Field
          label="Sent from"
          required
          hint="Orange Jelly is the usual choice. Choose The Anchor for a document that belongs to the pub, such as a supplier or hire agreement."
        >
          <Select
            name="brand"
            defaultValue="staff"
            options={[
              { value: 'staff', label: 'Orange Jelly' },
              { value: 'guest', label: 'The Anchor' },
            ]}
          />
        </Field>

        <FormFooter>
          <LinkButton href="/documents-to-sign" variant="secondary">
            Cancel
          </LinkButton>
          <FormSubmitButton variant="primary" pendingLabel="Starting">
            Start Document
          </FormSubmitButton>
        </FormFooter>
      </form>
    </PageLayout>
  )
}
