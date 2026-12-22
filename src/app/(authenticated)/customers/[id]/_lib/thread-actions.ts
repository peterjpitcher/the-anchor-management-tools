'use server'

import { z } from 'zod'
import { checkUserPermission } from '@/app/actions/rbac'
import { MessageService } from '@/services/messages'
import type { CustomerCommunication } from '@/types/communications'

const threadPageSchema = z.object({
  customerId: z.string().uuid(),
  before: z
    .object({
      createdAt: z.string().min(1).max(64),
      id: z.string().min(1).max(128),
    })
    .optional(),
})

export type CustomerThreadPageResult =
  | { success: true; messages: CustomerCommunication[]; hasMore: boolean }
  | { success: false; error: string }

/**
 * One page of a customer's message thread for the customer page: the newest messages, or
 * (with `before`) the page older than a message already on screen.
 *
 * The thread is message data, so it needs messages view as well as customers view, the same
 * checks as getCustomerMessages in src/app/actions/customerSmsActions.ts.
 */
export async function loadCustomerThreadPage(
  customerId: string,
  before?: { createdAt: string; id: string }
): Promise<CustomerThreadPageResult> {
  const parsed = threadPageSchema.safeParse({ customerId, before })
  if (!parsed.success) {
    return { success: false, error: 'Invalid request' }
  }

  const [canViewCustomer, canViewMessages] = await Promise.all([
    checkUserPermission('customers', 'view'),
    checkUserPermission('messages', 'view'),
  ])
  if (!canViewCustomer || !canViewMessages) {
    return { success: false, error: 'Insufficient permissions' }
  }

  try {
    const page = await MessageService.getCustomerMessages(parsed.data.customerId, {
      before: parsed.data.before,
    })
    return { success: true, messages: page.messages, hasMore: page.hasMore }
  } catch (error: unknown) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to load customer messages',
    }
  }
}
