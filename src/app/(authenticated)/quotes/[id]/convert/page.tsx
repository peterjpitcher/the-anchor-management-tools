import { notFound, redirect } from 'next/navigation'
import { PageLayout } from '@/ds'
import { checkUserPermission } from '@/app/actions/rbac'
import { getQuote } from '@/app/actions/quotes'
import { quotePageTitle } from '@/app/(authenticated)/invoices/_shared/nav'
import ConvertQuoteClient from './ConvertQuoteClient'

export const dynamic = 'force-dynamic'

interface Props {
  params: Promise<{ id: string }>
}

/** Convert to Invoice: needs invoice view and create, checked here before anything renders. */
export default async function ConvertQuotePage({ params }: Props): Promise<React.JSX.Element> {
  const { id } = await params

  const [canView, canCreate] = await Promise.all([
    checkUserPermission('invoices', 'view'),
    checkUserPermission('invoices', 'create'),
  ])
  if (!canView || !canCreate) {
    redirect('/unauthorized')
  }

  const result = await getQuote(id)
  if (result.error || !result.quote) {
    notFound()
  }

  const quote = result.quote
  const blocked =
    quote.status !== 'accepted'
      ? 'Only accepted quotes can be converted to invoices'
      : quote.converted_to_invoice_id
        ? 'This quote has already been converted to an invoice'
        : null

  if (blocked) {
    return (
      <PageLayout
        title="Convert to Invoice"
        subtitle="Review the quote details before converting"
        backButton={{ label: `Back to ${quotePageTitle(quote.quote_number)}`, href: `/quotes/${quote.id}` }}
        containerSize="md"
        error={blocked}
      />
    )
  }

  return <ConvertQuoteClient quote={quote} />
}
