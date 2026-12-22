'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button, ConfirmDialog, Field } from '@/ds'
import CustomerSearchInput from '@/components/features/customers/CustomerSearchInput'
import {
  ignoreUnmatchedCommunicationAction,
  linkUnmatchedCommunicationAction,
} from '@/app/actions/communications'

type Customer = {
  id: string
  first_name: string
  last_name: string | null
  mobile_number: string | null
  email: string | null
}

interface HoldingQueueActionsProps {
  unmatchedId: string
  candidateCustomerIds?: string[]
}

export function HoldingQueueActions({
  unmatchedId,
  candidateCustomerIds = [],
}: HoldingQueueActionsProps): React.ReactElement {
  const router = useRouter()
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [confirmIgnoreOpen, setConfirmIgnoreOpen] = useState(false)
  const [isPending, startTransition] = useTransition()

  function handleLink(): void {
    setMessage(null)
    if (!selectedCustomer) {
      setMessage('Choose a customer first.')
      return
    }

    startTransition(async () => {
      const formData = new FormData()
      formData.set('unmatchedId', unmatchedId)
      formData.set('customerId', selectedCustomer.id)
      const result = await linkUnmatchedCommunicationAction(formData)

      if (result.error) {
        setMessage(result.error)
        return
      }

      router.refresh()
    })
  }

  // Ignoring takes the message out of the queue for good, so it is confirmed first.
  function handleIgnore(): void {
    setMessage(null)
    setConfirmIgnoreOpen(false)
    startTransition(async () => {
      const formData = new FormData()
      formData.set('unmatchedId', unmatchedId)
      const result = await ignoreUnmatchedCommunicationAction(formData)

      if (result.error) {
        setMessage(result.error)
        return
      }

      router.refresh()
    })
  }

  return (
    <div className="mt-3 space-y-2">
      <Field label="Customer" className="max-w-xl">
        <CustomerSearchInput
          onCustomerSelect={setSelectedCustomer}
          selectedCustomerId={selectedCustomer?.id ?? null}
          placeholder="Search customers..."
          highlightCustomerIds={candidateCustomerIds}
          highlightLabel="Suggested"
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" onClick={handleLink} loading={isPending}>
          Link
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmIgnoreOpen(true)} loading={isPending}>
          Ignore
        </Button>
        {message && <p className="text-sm text-danger-fg" role="alert">{message}</p>}
      </div>
      <ConfirmDialog
        open={confirmIgnoreOpen}
        onClose={() => setConfirmIgnoreOpen(false)}
        onConfirm={handleIgnore}
        title="Ignore this message?"
        message="It leaves the holding queue and is not linked to any customer. This cannot be undone here."
        confirmLabel="Ignore"
        tone="danger"
      />
    </div>
  )
}
