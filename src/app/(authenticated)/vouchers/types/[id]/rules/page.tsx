import { notFound, redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { listVoucherTypes } from '@/app/actions/vouchers'
import { getTillCatalogue } from '@/lib/till/catalogue'
import { PageLayout, Alert } from '@/ds'
import { VOUCHERS_NAV } from '../../../_shared/nav'
import { TillRulesForm } from './TillRulesForm'

export const dynamic = 'force-dynamic'

export default async function VoucherTypeRulesPage({ params }: { params: Promise<{ id: string }> }) {
  const canManage = await checkUserPermission('vouchers', 'manage')
  if (!canManage) redirect('/unauthorized')

  const { id } = await params
  const [typesResult, feed] = await Promise.all([listVoucherTypes(), getTillCatalogue()])

  const layoutProps = {
    title: 'Vouchers',
    subtitle: 'Till rules: where and when a voucher type can be used',
    navItems: VOUCHERS_NAV,
    backButton: { label: 'Back to Types & Terms', href: '/vouchers/types' },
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

  const type = typesResult.data.find((candidate) => candidate.id === id)
  if (!type) notFound()

  return (
    <PageLayout {...layoutProps}>
      <TillRulesForm
        type={{
          id: type.id,
          displayTitle: type.displayTitle,
          rules: type.tillRules,
          offer: type.tillOffer,
          rulesPrinted: type.tillRulesPrinted,
        }}
        catalogue={feed.ok ? { categories: feed.catalogue.categories, products: feed.catalogue.products } : null}
      />
    </PageLayout>
  )
}
