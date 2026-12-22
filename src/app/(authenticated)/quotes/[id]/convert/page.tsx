import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getQuote } from '@/app/actions/quotes'
import { PageLayout } from '@/ds'
import { quotePageTitle } from '@/app/(authenticated)/invoices/_shared/nav'
import ConvertQuoteClient from './ConvertQuoteClient'

export const dynamic = 'force-dynamic'

interface Props {
  params: Promise<{ id: string }>
}

export default async function ConvertQuotePage({ params }: Props) {
  const { id } = await params

  if (!(await checkUserPermission('invoices', 'create'))) {
    redirect('/unauthorized')
  }

  const quoteResult = await getQuote(id)
  const quote = quoteResult.quote
  const layoutProps = {
    title: 'Convert to Invoice',
    subtitle: 'Review the quote details before converting',
    backButton: { label: `Back to ${quotePageTitle(quote?.quote_number)}`, href: `/quotes/${id}` },
    containerSize: 'md' as const,
  }

  if (quoteResult.error || !quote) {
    return <PageLayout {...layoutProps} error={quoteResult.error || 'Quote not found'} />
  }
  if (quote.status !== 'accepted') {
    return <PageLayout {...layoutProps} error="Only accepted quotes can be converted to invoices" />
  }
  if (quote.converted_to_invoice_id) {
    return <PageLayout {...layoutProps} error="This quote has already been converted to an invoice" />
  }

  return <ConvertQuoteClient quote={quote} />
}
