'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { convertQuoteToInvoice } from '@/app/actions/quotes'
import type { QuoteWithDetails } from '@/types/invoices'
import {
  PageLayout,
  Card,
  CardHeader,
  CardBody,
  Button,
  LinkButton,
  Alert,
  DescriptionList,
  FormFooter,
  toast,
} from '@/ds'
import { formatDateInLondon } from '@/lib/dateUtils'
import { quotePageTitle } from '@/app/(authenticated)/invoices/_shared/nav'

function formatCurrency(value: number | null | undefined): string {
  const amount = Number(value ?? 0)
  return `£${(Number.isFinite(amount) ? amount : 0).toFixed(2)}`
}

/** The convert step for one accepted, unconverted quote. The server page has checked both. */
export default function ConvertQuoteClient({ quote }: { quote: QuoteWithDetails }) {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [converting, setConverting] = useState(false)

  async function handleConvert() {
    setConverting(true)
    setError(null)

    try {
      const result = await convertQuoteToInvoice(quote.id)
      if (result.error) {
        throw new Error(result.error)
      }

      if (result.invoice) {
        toast.success('Quote converted to invoice successfully')
        router.push(`/invoices/${result.invoice.id}`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to convert quote')
      toast.error('Failed to convert quote to invoice')
      setConverting(false)
    }
  }

  const backHref = `/quotes/${quote.id}`

  return (
    <PageLayout
      title="Convert to Invoice"
      subtitle="Review the quote details before converting"
      // Back to the quote page, named as that page is titled ("Quote Q-001").
      backButton={{ label: `Back to ${quotePageTitle(quote.quote_number)}`, href: backHref }}
      containerSize="md"
    >
      {error && (
        <Alert tone="danger" title="Error">{error}</Alert>
      )}

      <Card>
        <CardHeader title="Quote Details" />
        <CardBody>
          <DescriptionList
            items={[
              { key: 'number', label: 'Quote Number', value: <span className="font-medium">{quote.quote_number}</span> },
              { key: 'vendor', label: 'Vendor', value: <span className="font-medium">{quote.vendor?.name || '-'}</span> },
              {
                key: 'quote_date',
                label: 'Quote Date',
                value: <span className="font-medium">{formatDateInLondon(quote.quote_date)}</span>,
              },
              {
                key: 'valid_until',
                label: 'Valid Until',
                value: <span className="font-medium">{formatDateInLondon(quote.valid_until)}</span>,
              },
              {
                key: 'total',
                label: 'Total Amount',
                value: <span className="text-lg font-bold">{formatCurrency(quote.total_amount)}</span>,
              },
            ]}
          />
        </CardBody>
      </Card>

      <Alert tone="info" title="What happens next?" role="status">
        {"A new invoice will be created with the same details as this quote. The invoice will have status 'Draft' and can be edited if needed. The invoice date will be today's date with payment due in 30 days. This quote will be marked as converted."}
      </Alert>

      <FormFooter>
        <LinkButton href={backHref} variant="secondary" disabled={converting}>
          Cancel
        </LinkButton>
        <Button variant="primary" onClick={handleConvert} loading={converting} disabled={converting}>
          Convert to Invoice
        </Button>
      </FormFooter>
    </PageLayout>
  )
}
