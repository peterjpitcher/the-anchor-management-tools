import { notFound, redirect } from 'next/navigation'
import { PageLayout } from '@/ds'
import { checkUserPermission } from '@/app/actions/rbac'
import { getQuote } from '@/app/actions/quotes'
import { getVendors } from '@/app/actions/vendors'
import { getLineItemCatalog } from '@/app/actions/invoices'
import { quotePageTitle } from '@/app/(authenticated)/invoices/_shared/nav'
import QuoteForm from '../../_components/QuoteForm'

export const dynamic = 'force-dynamic'

const EDITABLE_STATUSES = ['draft', 'sent', 'expired']

interface Props {
  params: Promise<{ id: string }>
}

/** Edit Quote: permission, the quote, vendors and catalogue are all loaded on the server. */
export default async function EditQuotePage({ params }: Props): Promise<React.JSX.Element> {
  const { id } = await params

  const canEdit = await checkUserPermission('invoices', 'edit')
  if (!canEdit) {
    redirect('/unauthorized')
  }

  const [quoteResult, vendorResult, catalogResult] = await Promise.all([
    getQuote(id),
    getVendors(),
    getLineItemCatalog(),
  ])

  if (quoteResult.error || !quoteResult.quote) {
    notFound()
  }

  const quote = quoteResult.quote
  const backHref = `/quotes/${quote.id}`
  // Back to the quote page, named as that page is titled ("Quote Q-001").
  const backButton = { label: `Back to ${quotePageTitle(quote.quote_number)}`, href: backHref }

  if (!EDITABLE_STATUSES.includes(quote.status) || quote.converted_to_invoice_id) {
    return (
      <PageLayout
        title="Edit Quote"
        subtitle="Update quote details"
        backButton={backButton}
        error="Only draft, sent, or expired unconverted quotes can be edited"
      />
    )
  }

  const loadError = vendorResult.error
    ? vendorResult.error
    : catalogResult.error
      ? catalogResult.error
      : null

  return (
    <QuoteForm
      title="Edit Quote"
      subtitle="Update quote details"
      backButton={backButton}
      quote={quote}
      vendors={vendorResult.vendors ?? []}
      catalogItems={catalogResult.items ?? []}
      loadError={loadError}
    />
  )
}
