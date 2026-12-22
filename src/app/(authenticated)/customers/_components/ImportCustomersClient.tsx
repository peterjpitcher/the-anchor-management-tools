'use client'

import { useRouter } from 'next/navigation'
import { importCustomers } from '@/app/actions/customers'
import {
  CustomerImport,
  type CustomerImportOutcome,
} from '@/components/features/customers/CustomerImport'
import type { Customer } from '@/types/database'
import { PageLayout } from '@/ds'
import { CUSTOMERS_BACK_LABEL } from '../_shared/nav'
import { CUSTOMERS_LIST_PATH } from '../_shared/list-url'

/** /customers/import: its own route, so Back and a refresh behave like any other page. */
export default function ImportCustomersClient() {
  const router = useRouter()

  // Returns the server's outcome rather than toasting it: CustomerImport shows the real counts.
  const handleImport = async (
    rows: Omit<Customer, 'id' | 'created_at'>[],
  ): Promise<CustomerImportOutcome> => {
    try {
      const result = await importCustomers(
        rows.map((row) => ({
          first_name: row.first_name,
          last_name: row.last_name ?? '',
          mobile_number: row.mobile_number ?? '',
          email: row.email ?? undefined,
        })),
      )
      if ('error' in result && result.error) {
        return { success: false, error: typeof result.error === 'string' ? result.error : 'Failed to import customers' }
      }
      if (!('success' in result) || !result.success) {
        return { success: false, error: 'Failed to import customers' }
      }
      const skippedInvalid = result.skippedInvalid ?? 0
      const skippedDuplicateInFile = result.skippedDuplicateInFile ?? 0
      const skippedExisting = result.skippedExisting ?? 0
      return {
        success: true,
        created: result.created ?? 0,
        skipped: skippedInvalid + skippedDuplicateInFile + skippedExisting,
        skippedInvalid,
        skippedDuplicateInFile,
        skippedExisting,
      }
    } catch {
      return { success: false, error: 'Failed to import customers' }
    }
  }

  return (
    <PageLayout
      title="Import Customers"
      subtitle="Import multiple customers from a CSV file"
      backButton={{ label: CUSTOMERS_BACK_LABEL, href: CUSTOMERS_LIST_PATH }}
    >
      <CustomerImport
        onImportComplete={handleImport}
        onCancel={() => router.push(CUSTOMERS_LIST_PATH)}
      />
    </PageLayout>
  )
}
