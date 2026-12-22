'use server'

import { getCurrentUser } from '@/lib/supabase/current-user'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { logAuditEvent } from './audit'
import { checkUserPermission } from './rbac'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import type { User as SupabaseUser } from '@supabase/supabase-js'
import { CustomerLabelService } from '@/services/customer-labels'

// Validation schemas
const CustomerLabelSchema = z.object({
  name: z.string().trim().min(1, 'Label name is required').max(255, 'Label name is too long'),
  description: z.string().max(1000, 'Description is too long').optional(),
  color: z.string().regex(/^#[0-9A-F]{6}$/i, 'Invalid color format'),
  icon: z.enum(['star', 'tag', 'users', 'heart', 'check', 'sparkles']).optional(),
  // The stored rules have no single shape (the seeded labels use {type, minimum_bookings},
  // the analytics labels {system, ...}, the settings page {}), so only require an object.
  auto_apply_rules: z.record(z.string(), z.unknown()).nullable().optional()
})

const AssignLabelSchema = z.object({
  customer_id: z.string().uuid('Invalid customer id'),
  label_id: z.string().uuid('Invalid label id'),
  notes: z.string().max(1000, 'Notes are too long').optional()
})

const uuidSchema = z.string().uuid()

type CustomerPermissionAction = 'view' | 'edit' | 'manage'

type CustomerPermissionResult =
  | { user: SupabaseUser }
  | { error: string }

/**
 * Passes when the user holds any one of `actions` on the customers module. Assigning and
 * removing a label accepts edit OR manage, matching the customers UPDATE policy
 * (20260402050000_fix_customer_rls.sql) and the UI, which shows the label controls to
 * customers:manage.
 */
async function requireCustomerPermission(
  ...actions: CustomerPermissionAction[]
): Promise<CustomerPermissionResult> {
  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Not authenticated' }
  }

  for (const action of actions) {
    if (await checkUserPermission('customers', action, user.id)) {
      return { user }
    }
  }

  return { error: 'Insufficient permissions' }
}

function firstIssueMessage(error: z.ZodError): string {
  return error.issues[0]?.message || 'Invalid input'
}

/*
 * Client choice: reads go through the request client, under RLS. The customer list already
 * reads customer_label_assignments joined to customer_labels that way, so SELECT on both is
 * known to work for staff. The write policies on these two tables are not in the migrations
 * folder (the tables pre-date the squashed baseline), so the writes stay on the admin client
 * after the permission check rather than risk a silent RLS refusal.
 */

export interface CustomerLabel {
  id: string
  name: string
  description?: string
  color: string
  icon?: string
  auto_apply_rules?: Record<string, unknown> | null
  created_at: string
  updated_at: string
}

export interface CustomerLabelAssignment {
  id: string
  customer_id: string
  label_id: string
  assigned_at: string
  assigned_by?: string
  auto_assigned: boolean
  notes?: string
  label?: CustomerLabel
}

export async function getCustomerLabels(): Promise<{ data?: CustomerLabel[], error?: string }> {
  try {
    const permission = await requireCustomerPermission('view')
    if ('error' in permission) {
      return { error: permission.error }
    }

    const supabase = await createClient()
    const { data, error } = await supabase
      .from('customer_labels')
      .select('*')
      .order('name')

    if (error) throw error

    return { data: (data || []) as CustomerLabel[] }
  } catch (error) {
    console.error('Error fetching customer labels:', error)
    return { error: 'Failed to fetch customer labels' }
  }
}

export async function createCustomerLabel(
  labelData: Omit<CustomerLabel, 'id' | 'created_at' | 'updated_at'>
): Promise<{ data?: CustomerLabel, error?: string }> {
  try {
    const permission = await requireCustomerPermission('manage')
    if ('error' in permission) {
      return { error: permission.error }
    }

    const { user } = permission

    const parsed = CustomerLabelSchema.safeParse(labelData)
    if (!parsed.success) {
      return { error: firstIssueMessage(parsed.error) }
    }
    const validatedData = parsed.data

    const admin = createAdminClient()
    const { data, error } = await admin
      .from('customer_labels')
      .insert(validatedData)
      .select()
      .single()

    if (error) throw error

    // Log audit event
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'create',
      resource_type: 'customer_label',
      resource_id: data.id,
      operation_status: 'success',
      new_values: { name: data.name }
    })

    revalidatePath('/customers')
    return { data }
  } catch (error) {
    console.error('Error creating customer label:', error)
    return { error: 'Failed to create customer label' }
  }
}

export async function updateCustomerLabel(
  id: string,
  labelData: Partial<Omit<CustomerLabel, 'id' | 'created_at' | 'updated_at'>>
): Promise<{ success?: boolean, error?: string }> {
  try {
    const permission = await requireCustomerPermission('manage')
    if ('error' in permission) {
      return { error: permission.error }
    }

    const { user } = permission

    if (!uuidSchema.safeParse(id).success) {
      return { error: 'Customer label not found' }
    }

    const parsed = CustomerLabelSchema.partial().safeParse(labelData)
    if (!parsed.success) {
      return { error: firstIssueMessage(parsed.error) }
    }
    const validatedData = parsed.data

    const admin = createAdminClient()
    const { data: existing, error: fetchError } = await admin
      .from('customer_labels')
      .select('*')
      .eq('id', id)
      .maybeSingle()

    if (fetchError) {
      console.error('Error loading customer label before update:', fetchError)
      return { error: 'Failed to load customer label' }
    }

    if (!existing) {
      return { error: 'Customer label not found' }
    }

    const { data, error } = await admin
      .from('customer_labels')
      .update(validatedData)
      .eq('id', id)
      .select()
      .maybeSingle()

    if (error) throw error
    if (!data) {
      return { error: 'Customer label not found' }
    }

    // Log audit event
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'customer_label',
      resource_id: id,
      operation_status: 'success',
      old_values: existing,
      new_values: data
    })

    revalidatePath('/customers')
    return { success: true }
  } catch (error) {
    console.error('Error updating customer label:', error)
    return { error: 'Failed to update customer label' }
  }
}

export async function deleteCustomerLabel(id: string): Promise<{ success?: boolean, error?: string }> {
  try {
    const permission = await requireCustomerPermission('manage')
    if ('error' in permission) {
      return { error: permission.error }
    }

    const { user } = permission

    if (!uuidSchema.safeParse(id).success) {
      return { error: 'Customer label not found' }
    }

    const admin = createAdminClient()
    const { data: label, error: fetchError } = await admin
      .from('customer_labels')
      .select('*')
      .eq('id', id)
      .maybeSingle()

    if (fetchError) {
      console.error('Error loading customer label before delete:', fetchError)
      return { error: 'Failed to load customer label' }
    }

    if (!label) {
      return { error: 'Customer label not found' }
    }

    const { data: deletedLabel, error } = await admin
      .from('customer_labels')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle()

    if (error) throw error
    if (!deletedLabel) {
      return { error: 'Customer label not found' }
    }

    // Log audit event
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'delete',
      resource_type: 'customer_label',
      resource_id: id,
      operation_status: 'success',
      old_values: { name: label.name }
    })

    revalidatePath('/customers')
    return { success: true }
  } catch (error) {
    console.error('Error deleting customer label:', error)
    return { error: 'Failed to delete customer label' }
  }
}

export async function assignLabelToCustomer(
  data: z.infer<typeof AssignLabelSchema>
): Promise<{ success?: boolean, error?: string }> {
  try {
    const permission = await requireCustomerPermission('edit', 'manage')
    if ('error' in permission) {
      return { error: permission.error }
    }

    const { user } = permission

    const parsed = AssignLabelSchema.safeParse(data)
    if (!parsed.success) {
      return { error: firstIssueMessage(parsed.error) }
    }
    const validatedData = parsed.data

    const admin = createAdminClient()
    const { error } = await admin
      .from('customer_label_assignments')
      .insert({
        ...validatedData,
        assigned_by: user.id,
        auto_assigned: false
      })

    if (error) {
      if (error.code === '23505') {
        return { error: 'This label is already assigned to the customer' }
      }
      throw error
    }

    // Log audit event
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'assign_label',
      resource_type: 'customer',
      resource_id: validatedData.customer_id,
      operation_status: 'success',
      new_values: { label_id: validatedData.label_id }
    })

    revalidatePath('/customers')
    revalidatePath(`/customers/${validatedData.customer_id}`)
    return { success: true }
  } catch (error) {
    console.error('Error assigning label to customer:', error)
    return { error: 'Failed to assign label' }
  }
}

export async function removeLabelFromCustomer(
  customerId: string,
  labelId: string
): Promise<{ success?: boolean, error?: string }> {
  try {
    const permission = await requireCustomerPermission('edit', 'manage')
    if ('error' in permission) {
      return { error: permission.error }
    }

    const { user } = permission

    if (!uuidSchema.safeParse(customerId).success || !uuidSchema.safeParse(labelId).success) {
      return { error: 'Label assignment not found' }
    }

    const admin = createAdminClient()
    const { data: removedAssignment, error } = await admin
      .from('customer_label_assignments')
      .delete()
      .eq('customer_id', customerId)
      .eq('label_id', labelId)
      .select('customer_id, label_id')
      .maybeSingle()

    if (error) throw error
    if (!removedAssignment) {
      return { error: 'Label assignment not found' }
    }

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'remove_label',
      resource_type: 'customer',
      resource_id: customerId,
      operation_status: 'success',
      old_values: { label_id: labelId }
    })

    revalidatePath('/customers')
    revalidatePath(`/customers/${customerId}`)
    return { success: true }
  } catch (error) {
    console.error('Error removing label from customer:', error)
    return { error: 'Failed to remove label' }
  }
}

export async function getCustomerLabelAssignments(
  customerId: string
): Promise<{ data?: CustomerLabelAssignment[], error?: string }> {
  try {
    const permission = await requireCustomerPermission('view')
    if ('error' in permission) {
      return { error: permission.error }
    }

    if (!uuidSchema.safeParse(customerId).success) {
      return { error: 'Invalid customer id' }
    }

    const supabase = await createClient()
    const { data, error } = await supabase
      .from('customer_label_assignments')
      .select(`
        *,
        label:customer_labels(*)
      `)
      .eq('customer_id', customerId)
      .order('assigned_at', { ascending: false })

    if (error) throw error

    return { data: (data || []) as CustomerLabelAssignment[] }
  } catch (error) {
    console.error('Error fetching customer label assignments:', error)
    return { error: 'Failed to fetch customer labels' }
  }
}

export async function applyLabelsRetroactively(): Promise<{
  data?: { customer_id: string, applied_labels: string[] }[],
  /** "New Customer" labels dropped because the customer is no longer new */
  expiredNewCustomer?: number,
  /** True when the category stats rebuild failed, so labels were applied against the previous stats */
  statsRebuildFailed?: boolean,
  error?: string
}> {
  try {
    const permission = await requireCustomerPermission('manage')
    if ('error' in permission) {
      return { error: permission.error }
    }

    const { user } = permission

    // The underlying RPC returns void, so the service diffs the assignments
    // table to report what actually changed. The audit entry used to record a
    // hard-coded zero because it read `.length` off that void result.
    const { applied, expiredNewCustomer, statsRebuildFailed } = await CustomerLabelService.applyLabelsRetroactively();

    // Log audit event
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'apply_labels_retroactively',
      resource_type: 'customer_labels',
      resource_id: 'bulk',
      operation_status: 'success',
      additional_info: {
        customers_labelled: applied.length,
        labels_applied: applied.reduce((total, entry) => total + entry.applied_labels.length, 0),
        new_customer_labels_expired: expiredNewCustomer,
        stats_rebuild_failed: statsRebuildFailed,
        timestamp: new Date().toISOString()
      }
    })

    revalidatePath('/customers')
    return { data: applied, expiredNewCustomer, statsRebuildFailed }
  } catch (error) {
    console.error('Error applying labels retroactively:', error)
    return { error: 'Failed to apply labels retroactively' }
  }
}
