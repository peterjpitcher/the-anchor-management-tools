'use server'

import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { checkUserPermission } from '@/app/actions/rbac'
import { readBulkCustomerLabels, type BulkCustomerLabelsResult } from '@/lib/customers/bulk-labels'

/**
 * The ids travel in the query string of one `.in()` filter, so the list is capped. The
 * customer list asks for one page at a time (at most 100).
 */
const MAX_BULK_LABEL_CUSTOMERS = 500

const BulkCustomerIdsSchema = z
  .array(z.string().uuid('Invalid customer id'))
  .max(MAX_BULK_LABEL_CUSTOMERS, `Ask for at most ${MAX_BULK_LABEL_CUSTOMERS} customers at a time`)

export async function getBulkCustomerLabels(customerIds: string[]): Promise<BulkCustomerLabelsResult> {
  try {
    const canView = await checkUserPermission('customers', 'view')
    if (!canView) return { error: 'Permission denied' }

    const parsed = BulkCustomerIdsSchema.safeParse(customerIds)
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message || 'Invalid customer ids' }
    }

    const ids = Array.from(new Set(parsed.data))
    if (ids.length === 0) return { assignments: {} }

    const supabase = await createClient()

    // Get all assignments for the given customer IDs (label data joined inline)
    return await readBulkCustomerLabels(supabase, ids)
  } catch (error) {
    console.error('Error in getBulkCustomerLabels:', error)
    return { error: 'An unexpected error occurred' }
  }
}
