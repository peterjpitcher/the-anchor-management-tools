'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { Button, ConfirmDialog, toast } from '@/ds'
import { deleteCustomer } from '@/app/actions/customers'
import { CUSTOMERS_LIST_HREF } from '../_lib/return-to'

// Each dialog is fetched the first time it is opened, not with the page.
const CustomerEmailModal = dynamic(
  () => import('./CustomerEmailModal').then((module) => module.CustomerEmailModal),
  { ssr: false }
)
const MergeCustomerDialog = dynamic(
  () => import('@/components/features/customers/MergeCustomerDialog').then((module) => module.MergeCustomerDialog),
  { ssr: false }
)

interface CustomerHeaderActionsProps {
  customerId: string
  customerName: string
  email: string | null
  canEmailCustomer: boolean
  /** Merging folds this record into another and anonymises it, so it needs customers delete (BK-164). */
  canMergeCustomers: boolean
  canDeleteCustomers: boolean
  canClearEmailBlock: boolean
}

/** The customer page's header actions: Email Customer, Merge Into… and Delete. */
export function CustomerHeaderActions({
  customerId,
  customerName,
  email,
  canEmailCustomer,
  canMergeCustomers,
  canDeleteCustomers,
  canClearEmailBlock,
}: CustomerHeaderActionsProps): React.JSX.Element | null {
  const router = useRouter()
  const [emailOpen, setEmailOpen] = useState(false)
  const [emailMounted, setEmailMounted] = useState(false)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeMounted, setMergeMounted] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)

  const showEmail = canEmailCustomer && Boolean(email)
  if (!showEmail && !canMergeCustomers && !canDeleteCustomers) return null

  async function confirmDelete() {
    try {
      const result = await deleteCustomer(customerId)
      if ('error' in result && result.error) throw new Error(result.error)
      // Some personal data could not be removed: say so, with what is left and how to finish it,
      // rather than report a clean delete (the record is hidden either way).
      if ('incomplete' in result && result.incomplete) {
        toast.error(`Customer deleted, but not everything was removed. ${result.message ?? ''}`.trim(), {
          duration: 15000,
        })
      } else {
        toast.success('Customer deleted. Their details are removed and their opt-outs kept.')
      }
      setDeleteOpen(false)
      router.push(CUSTOMERS_LIST_HREF)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to delete customer')
      setDeleteOpen(false)
    }
  }

  return (
    <>
      {showEmail && (
        <Button
          variant="secondary"
          size="sm"
          type="button"
          onClick={() => {
            setEmailMounted(true)
            setEmailOpen(true)
          }}
        >
          Email Customer
        </Button>
      )}
      {canMergeCustomers && (
        <Button
          variant="secondary"
          size="sm"
          type="button"
          onClick={() => {
            setMergeMounted(true)
            setMergeOpen(true)
          }}
        >
          Merge Into…
        </Button>
      )}
      {canDeleteCustomers && (
        <Button variant="danger" size="sm" type="button" onClick={() => setDeleteOpen(true)}>
          Delete
        </Button>
      )}

      {showEmail && emailMounted && email && (
        <CustomerEmailModal
          open={emailOpen}
          onClose={() => setEmailOpen(false)}
          customerId={customerId}
          customerName={customerName}
          email={email}
          canClearBlock={canClearEmailBlock}
        />
      )}

      {canMergeCustomers && mergeMounted && (
        <MergeCustomerDialog
          open={mergeOpen}
          onClose={() => setMergeOpen(false)}
          customerId={customerId}
          customerName={customerName}
        />
      )}

      {/* The same wording as the delete on the customer list. deleteCustomer anonymises the record
          through the shared erasure path and refuses while the customer has bookings coming up
          (BK-161), so the copy describes exactly that. */}
      {canDeleteCustomers && (
        <ConfirmDialog
          open={deleteOpen}
          onClose={() => setDeleteOpen(false)}
          title="Delete Customer"
          message={
            <div className="space-y-2">
              <p>
                Delete {customerName}? Their name, phone number, email and notes are removed, and the
                wording of their messages is cleared. Their past bookings stay, without their details,
                so totals and history still add up.
              </p>
              <p>
                Any opt-outs they gave are kept, so if they book again they start opted out. A customer
                with bookings coming up cannot be deleted until those are cancelled or moved.
              </p>
              <p className="font-medium">This cannot be undone.</p>
            </div>
          }
          confirmLabel="Delete"
          tone="danger"
          onConfirm={confirmDelete}
        />
      )}
    </>
  )
}
