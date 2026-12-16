import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getSlipCreateContext } from '@/app/actions/voucher-slips'
import { PageLayout, Alert } from '@/ds'
import { getVouchersNav } from '../_shared/nav-server'
import { CreateSlipClient } from './CreateSlipClient'

export const dynamic = 'force-dynamic'

export default async function CreateVoucherPage() {
  const canCreate = await checkUserPermission('vouchers', 'create')
  if (!canCreate) redirect('/unauthorized')

  // The voucher's own page needs manage: without it, the made voucher is shown on this screen instead.
  const [contextResult, canManage] = await Promise.all([
    getSlipCreateContext(),
    checkUserPermission('vouchers', 'manage'),
  ])

  // A top-level tab: no back button. One form, so the narrow form width.
  const layoutProps = {
    title: 'Vouchers',
    subtitle: 'Create: make a voucher for a customer and print it at the bar',
    navItems: await getVouchersNav(),
    containerSize: 'md' as const,
  }

  if (contextResult.error || !contextResult.data) {
    return (
      <PageLayout {...layoutProps}>
        <Alert tone="danger" title="Could not load the Create screen">
          {contextResult.error ?? 'Something went wrong. Refresh to try again.'}
        </Alert>
      </PageLayout>
    )
  }

  return (
    <PageLayout {...layoutProps}>
      <CreateSlipClient context={contextResult.data} canOpenVoucher={canManage} />
    </PageLayout>
  )
}
