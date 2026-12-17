import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { currentUserCanGovernReceiptRules, getReceiptRulesPageData } from '@/app/actions/receipts'
import { ReceiptsPageChrome } from '../_components/ReceiptsPageChrome'
import { ReceiptRulesTab } from '../_components/ui/ReceiptRulesTab'
import { ReceiptStatStrip } from '../_components/ui/ReceiptStatStrip'
import { aiSpendChip } from '../_components/ui/aiSpend'

export default async function ReceiptsRulesPage(): Promise<React.JSX.Element> {
  const [canView, canManage] = await Promise.all([
    checkUserPermission('receipts', 'view'),
    checkUserPermission('receipts', 'manage'),
  ])
  if (!canView) {
    redirect('/unauthorized')
  }

  const [data, canGovernRules] = await Promise.all([getReceiptRulesPageData(), currentUserCanGovernReceiptRules()])

  return (
    <ReceiptsPageChrome
      subtitle="Rules: what is tagged and closed for you, suggested rules, the lock date and AI spend"
      navState={{ view: 'rules' }}
      canManage={canManage}
    >
      <ReceiptStatStrip chips={[aiSpendChip(data.aiUsageBreakdown, data.openAICost)]} label="AI spend" />
      <ReceiptRulesTab data={data} canGovernRules={canGovernRules} />
    </ReceiptsPageChrome>
  )
}
