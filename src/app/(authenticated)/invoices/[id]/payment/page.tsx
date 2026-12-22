import { notFound, redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getInvoice, getReceiptEmailContext } from '@/app/actions/invoices'
import { PageLayout } from '@/ds'
import { invoicePageTitle } from '../../_shared/nav'
import RecordPaymentClient from './RecordPaymentClient'

export const dynamic = 'force-dynamic'

interface Props {
  params: Promise<{ id: string }>
}

export default async function RecordPaymentPage({ params }: Props) {
  const { id } = await params

  if (!(await checkUserPermission('invoices', 'edit'))) {
    redirect('/unauthorized')
  }

  // The receipt lookup is separate from the invoice so a failure there costs the page only the
  // name on the receipt tick, not the form.
  const [invoiceResult, receiptResult] = await Promise.all([
    getInvoice(id),
    getReceiptEmailContext(id).catch(() => ({ context: undefined })),
  ])

  if (invoiceResult.error) {
    return (
      <PageLayout
        title="Record Payment"
        subtitle="Update invoice balances"
        backButton={{ label: `Back to ${invoicePageTitle(null)}`, href: `/invoices/${id}` }}
        containerSize="md"
        error={invoiceResult.error}
      />
    )
  }
  if (!invoiceResult.invoice) {
    notFound()
  }

  return <RecordPaymentClient invoice={invoiceResult.invoice} receiptContext={receiptResult?.context ?? null} />
}
