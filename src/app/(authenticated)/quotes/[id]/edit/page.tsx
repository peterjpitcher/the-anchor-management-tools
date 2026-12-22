import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getQuote } from '@/app/actions/quotes'
import { getLineItemCatalog } from '@/app/actions/invoices'
import { getVendors } from '@/app/actions/vendors'
import { PageLayout } from '@/ds'
import { quotePageTitle } from '@/app/(authenticated)/invoices/_shared/nav'
import EditQuoteClient from './EditQuoteClient'

export const dynamic = 'force-dynamic'

interface Props {
  params: Promise<{ id: string }>
}

export default async function EditQuotePage({ params }: Props) {
  const { id } = await params

  if (!(await checkUserPermission('invoices', 'edit'))) {
    redirect('/unauthorized')
  }

  const [quoteResult, vendorsResult, catalogResult] = await Promise.all([
    getQuote(id),
    getVendors(),
    getLineItemCatalog(),
  ])

  const quote = quoteResult.quote
  const layoutProps = {
    title: 'Edit Quote',
    subtitle: 'Update quote details',
    backButton: { label: `Back to ${quotePageTitle(quote?.quote_number)}`, href: `/quotes/${id}` },
  }

  if (quoteResult.error || !quote) {
    return <PageLayout {...layoutProps} error={quoteResult.error || 'Quote not found'} />
  }
  if (!['draft', 'sent', 'expired'].includes(quote.status) || quote.converted_to_invoice_id) {
    return <PageLayout {...layoutProps} error="Only draft, sent, or expired unconverted quotes can be edited" />
  }
  const loadError = vendorsResult.error || catalogResult.error
  if (loadError) {
    return <PageLayout {...layoutProps} error={loadError} />
  }

  return (
    <EditQuoteClient
      quote={quote}
      vendors={vendorsResult.vendors ?? []}
      catalogItems={catalogResult.items ?? []}
    />
  )
}
