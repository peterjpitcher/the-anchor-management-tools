import ReceiptBulkReviewClient from '@/app/(authenticated)/receipts/_components/ReceiptBulkReviewClient'
import { getReceiptBulkReviewData } from '@/app/actions/receipts'
import { getReceiptCategoryProposals } from '@/app/actions/receipt-ai'
import { SuggestedCategoriesCard } from '../_components/ui/SuggestedCategoriesCard'
import { Alert } from '@/ds'
import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { receiptTransactionStatusSchema } from '@/lib/validation'
import type { ReceiptTransaction } from '@/types/database'
import { ReceiptsPageChrome } from '../_components/ReceiptsPageChrome'

const STATUS_VALUES = new Set(receiptTransactionStatusSchema.options)
const BULK_SUBTITLE = 'Bulk: group similar transactions, confirm AI suggestions and roll out rules in one sweep'

type BulkStatus = ReceiptTransaction['status']

type PageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

export default async function ReceiptsBulkPage({ searchParams }: PageProps) {
  const canManage = await checkUserPermission('receipts', 'manage')
  if (!canManage) {
    redirect('/unauthorized')
  }

  const resolvedParams = searchParams ? await searchParams : {}

  const limitParam = typeof resolvedParams?.limit === 'string' ? Number.parseInt(resolvedParams.limit, 10) : NaN
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : undefined

  const rawStatuses = typeof resolvedParams?.statuses === 'string' ? resolvedParams.statuses.split(',') : []
  const statuses: BulkStatus[] | undefined = rawStatuses.length
    ? rawStatuses
        .map((status) => status.trim())
        .filter((status): status is BulkStatus => STATUS_VALUES.has(status as BulkStatus))
    : undefined

  const onlyUnclassified = resolvedParams?.all === '1' ? false : true
  const useFuzzyGrouping = resolvedParams?.fuzzy === '1'

  // The suggestions do not depend on the groups, so both are read at once. The suggestions action
  // never throws: it returns an error the card shows, and the rest of the page still works.
  const proposalsPromise = getReceiptCategoryProposals().catch((error: unknown) => {
    console.error('Failed to load suggested categories for bulk review', error)
    return { groups: undefined, error: 'The suggested categories could not be loaded.' } as Awaited<
      ReturnType<typeof getReceiptCategoryProposals>
    >
  })

  let data
  let loadError: string | null = null

  try {
    data = await getReceiptBulkReviewData({
      limit,
      statuses,
      onlyUnclassified,
      useFuzzyGrouping,
    })
  } catch (err) {
    console.error('Bulk review data load failed', err)
    if (err instanceof Error) {
      loadError = err.message
    } else if (err !== null && typeof err === 'object' && 'message' in err) {
      loadError = String((err as Record<string, unknown>).message)
    } else {
      loadError = 'Failed to load bulk review data'
    }
  }

  if (loadError || !data) {
    return (
      <ReceiptsPageChrome
        subtitle={BULK_SUBTITLE}
        navState={{ view: 'bulk' }}
        canManage={canManage}
      >
        <Alert
          tone="danger"
          title="Failed to load bulk review"
        >
          {loadError ?? 'An unexpected error occurred. Please try again.'}
        </Alert>
      </ReceiptsPageChrome>
    )
  }

  const proposals = await proposalsPromise

  const filters = {
    limit: data.config.limit,
    statuses: data.config.statuses,
    onlyUnclassified: data.config.onlyUnclassified,
  }

  return (
    <ReceiptsPageChrome
      subtitle={BULK_SUBTITLE}
      navState={{ view: 'bulk' }}
      canManage={canManage}
    >
      <SuggestedCategoriesCard initialGroups={proposals.groups ?? []} loadError={proposals.error ?? null} />
      <ReceiptBulkReviewClient initialData={data} initialFilters={filters} />
    </ReceiptsPageChrome>
  )
}
