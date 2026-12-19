'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import { Button, Card, CardBody, CardHeader, DescriptionList, Modal, PageLoading, SubHeading, toast } from '@/ds'
import { updateCustomer } from '@/app/actions/customers'
import { UpdateBookingContactsModal } from '@/components/features/customers/UpdateBookingContactsModal'
import type { CustomerLabel, CustomerLabelAssignment } from '@/app/actions/customer-labels'
import type { BookingContactOffer } from '@/services/private-bookings/contact-sync'
import type { Customer } from '@/types/database'
import { formatDateForMetric } from '../_lib/format'
import type { CustomerDetail } from '../_lib/types'
import { CustomerLabels } from './CustomerLabels'

// The edit form is fetched the first time Edit Details is opened, not with the page.
const CustomerForm = dynamic(
  () => import('@/components/features/customers/CustomerForm').then((module) => module.CustomerForm),
  { ssr: false, loading: () => <PageLoading inline label="Loading form" className="py-4" /> }
)

/** Links the Edit Customer dialog's footer buttons to the form in its body. */
const EDIT_CUSTOMER_FORM_ID = 'edit-customer-form'

interface CustomerDetailsCardProps {
  customer: CustomerDetail
  customerName: string
  canManageCustomers: boolean
  canEditLabels: boolean
  labelAssignments: CustomerLabelAssignment[]
  availableLabels: CustomerLabel[]
  labelsError: string | null
}

function Missing({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <span className="text-text-soft italic">{children}</span>
}

export function CustomerDetailsCard({
  customer,
  customerName,
  canManageCustomers,
  canEditLabels,
  labelAssignments,
  availableLabels,
  labelsError,
}: CustomerDetailsCardProps): React.JSX.Element {
  const [isEditing, setIsEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  // BK-163: upcoming private hires still carrying the phone or email just changed on the customer.
  const [bookingsWithOldContact, setBookingsWithOldContact] = useState<BookingContactOffer[]>([])

  // CustomerForm takes the shared Customer shape.
  const formCustomer: Customer = {
    id: customer.id,
    first_name: customer.firstName,
    last_name: customer.lastName,
    email: customer.email,
    mobile_number: customer.mobileNumber ?? '',
    created_at: customer.createdAt,
  }

  async function handleUpdate(data: Omit<Customer, 'id' | 'created_at'>) {
    setSaving(true)
    try {
      const formData = new FormData()
      formData.append('first_name', data.first_name)
      if (data.last_name) formData.append('last_name', data.last_name)
      // Always sent, even when blank. Omitting a cleared email made the server treat it as
      // "not edited" and keep the old address.
      formData.append('email', data.email ?? '')
      if (data.mobile_number) formData.append('mobile_number', data.mobile_number)
      formData.append('default_country_code', '44')

      const result = await updateCustomer(customer.id, formData)
      if (result.error) {
        toast.error(result.error)
        return
      }

      // updateCustomer revalidates this page, so the new details arrive without a reload.
      toast.success('Customer updated successfully')
      setIsEditing(false)
      setBookingsWithOldContact(result.privateBookingsWithOldContact ?? [])
    } catch {
      toast.error('Failed to update customer')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Customer Details"
        action={
          canManageCustomers ? (
            <Button variant="secondary" size="sm" type="button" onClick={() => setIsEditing(true)}>
              Edit Details
            </Button>
          ) : undefined
        }
      />
      <CardBody className="space-y-4">
        <DescriptionList
          columns={1}
          items={[
            { key: 'name', label: 'Name', value: customerName || <Missing>No name</Missing> },
            {
              key: 'mobile',
              label: 'Mobile',
              value: customer.mobileNumber || <Missing>No mobile number</Missing>,
            },
            {
              key: 'email',
              label: 'Email',
              value: customer.email ? <span className="break-all">{customer.email}</span> : <Missing>No email</Missing>,
            },
            { key: 'since', label: 'Customer since', value: formatDateForMetric(customer.createdAt) },
          ]}
        />

        <div className="space-y-2 border-t border-border pt-4">
          <SubHeading>Labels</SubHeading>
          <CustomerLabels
            customerId={customer.id}
            canEdit={canEditLabels}
            assignments={labelAssignments}
            availableLabels={availableLabels}
            error={labelsError}
          />
        </div>
      </CardBody>

      {canManageCustomers && (
        <Modal
          open={isEditing}
          onClose={() => {
            if (saving) return
            setIsEditing(false)
          }}
          title="Edit Customer"
          footer={
            <>
              <Button variant="secondary" type="button" onClick={() => setIsEditing(false)} disabled={saving}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" form={EDIT_CUSTOMER_FORM_ID} loading={saving}>
                Save Changes
              </Button>
            </>
          }
        >
          {isEditing && (
            <CustomerForm
              formId={EDIT_CUSTOMER_FORM_ID}
              customer={formCustomer}
              onSubmit={handleUpdate}
              onCancel={() => setIsEditing(false)}
            />
          )}
        </Modal>
      )}

      <UpdateBookingContactsModal
        customerId={customer.id}
        offers={bookingsWithOldContact}
        onClose={() => setBookingsWithOldContact([])}
      />
    </Card>
  )
}
