'use client'

import { useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button, Dropdown, DropdownItem, Icon, toast } from '@/ds'
import { requeueUnclassifiedTransactions } from '@/app/actions/receipts'
import { usePermissions } from '@/contexts/PermissionContext'

/**
 * The header's "More" menu. Re-classify untagged lives here: it is a clean-up, not a daily
 * button. The request runs from this component, which stays mounted while the menu opens and
 * closes, so choosing the item does not lose the pending state or the result.
 */
export function ReceiptMoreMenu() {
  const { hasPermission } = usePermissions()
  const canManage = hasPermission('receipts', 'manage')
  const router = useRouter()
  const [isPending, startTransition] = useTransition()

  if (!canManage) return null

  function handleRequeue() {
    startTransition(async () => {
      const result = await requeueUnclassifiedTransactions()
      if (!result.success) {
        toast.error(result.error ?? 'Failed to queue classifications')
        return
      }
      const count = result.queued ?? 0
      const alreadyAsked = result.alreadyAsked ?? 0
      // A payment is only sent once per version of the question, so a second click no longer
      // pays to ask the same thing again. Say so, or "nothing queued" reads like a fault.
      const asked =
        alreadyAsked > 0
          ? ` ${alreadyAsked} already asked and not sent again.`
          : ''
      toast.success(
        count > 0
          ? `Queued ${count} transaction${count !== 1 ? 's' : ''} for AI classification.${asked}`
          : alreadyAsked > 0
            ? `Nothing new to send.${asked}`
            : 'No untagged transactions found'
      )
      if (count > 0) {
        router.refresh()
      }
    })
  }

  return (
    <Dropdown
      trigger={
        <Button variant="ghost" size="sm" icon={<Icon name="moreHorizontal" size={16} />} loading={isPending}>
          More
        </Button>
      }
    >
      <DropdownItem onClick={handleRequeue} disabled={isPending}>
        Re-classify untagged
      </DropdownItem>
    </Dropdown>
  )
}
