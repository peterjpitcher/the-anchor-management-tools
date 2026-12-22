'use client'

import { useRouter } from 'next/navigation'
import { createCustomer } from '@/app/actions/customers'
import { CustomerForm } from '@/components/features/customers/CustomerForm'
import { PageLayout, toast } from '@/ds'
import { CUSTOMERS_BACK_LABEL } from '../_shared/nav'
import { buildCustomerFormData, type CustomerFormValues } from '../_shared/customer-form-data'
import { CUSTOMERS_LIST_PATH } from '../_shared/list-url'

/** /customers/new: its own route, so Back and a refresh behave like any other page. */
export default function NewCustomerClient() {
  const router = useRouter()

  const handleCreate = async (values: CustomerFormValues) => {
    try {
      const result = await createCustomer(buildCustomerFormData(values))
      if ('error' in result && result.error) {
        toast.error(typeof result.error === 'string' ? result.error : 'Failed to create customer')
        return
      }
      toast.success('Customer created')
      const id = 'data' in result ? (result.data as { id?: string } | undefined)?.id : undefined
      router.push(id ? `/customers/${id}` : CUSTOMERS_LIST_PATH)
    } catch {
      toast.error('Failed to create customer')
    }
  }

  return (
    <PageLayout
      title="New Customer"
      subtitle="Create a new customer"
      backButton={{ label: CUSTOMERS_BACK_LABEL, href: CUSTOMERS_LIST_PATH }}
      containerSize="md"
    >
      <CustomerForm framed onSubmit={handleCreate} onCancel={() => router.push(CUSTOMERS_LIST_PATH)} />
    </PageLayout>
  )
}
