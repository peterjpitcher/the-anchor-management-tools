import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getVoucherInStockByType, listVoucherTypes } from '@/app/actions/vouchers'
import { PageLayout, Alert } from '@/ds'
import { getVouchersNav } from '../_shared/nav-server'
import { GenerateClient } from './GenerateClient'

export const dynamic = 'force-dynamic'

export default async function GenerateVouchersPage({
  searchParams,
}: {
  searchParams: Promise<{ batch?: string }>
}) {
  const canManage = await checkUserPermission('vouchers', 'manage')
  if (!canManage) redirect('/unauthorized')

  const [params, typesResult, navItems] = await Promise.all([searchParams, listVoucherTypes(), getVouchersNav()])

  // One form and no table, so the narrow form width. A top-level tab: no back button.
  const layoutProps = {
    title: 'Vouchers',
    subtitle: 'Generate: a print batch of physical voucher cards',
    navItems,
    containerSize: 'md' as const,
  }

  if (typesResult.error || !typesResult.data) {
    return (
      <PageLayout {...layoutProps}>
        <Alert tone="danger" title="Could not load voucher types">
          {typesResult.error ?? 'Something went wrong. Refresh to try again.'}
        </Alert>
      </PageLayout>
    )
  }

  // Email-only types (the return-visit vouchers) are never printed.
  const printable = typesResult.data.filter((type) => type.active && !type.digitalOnly)
  // Only the in-stock count per printable type: count queries, not the whole overview.
  const stockResult = await getVoucherInStockByType(printable.map((type) => type.id))
  const stockByType = stockResult.data ?? {}
  const types = printable.map((type) => ({
    typeId: type.id,
    displayTitle: type.displayTitle,
    inStock: stockByType[type.id] ?? 0,
  }))

  return (
    <PageLayout {...layoutProps}>
      <GenerateClient types={types} initialBatchId={params.batch ?? null} />
    </PageLayout>
  )
}
