'use server'

import { z } from 'zod'

import { checkUserPermission } from '@/app/actions/rbac'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentUser } from '@/lib/supabase/current-user'

type ActionResult<T = undefined> = { success?: boolean; error?: string; data?: T }

/** Matches the import action's row cap. */
const MAX_EMAILS = 5000
/** Keeps each `in` filter well inside PostgREST's URL limit. */
const IN_CHUNK_SIZE = 200

const emailsSchema = z.array(z.string().max(320)).max(MAX_EMAILS, `At most ${MAX_EMAILS} addresses at a time`)

/**
 * Which of a CSV's addresses are already business contacts, so the import preview can flag
 * them before anything is written.
 *
 * Replaces paging through the whole contact list from the browser (which stopped at 5,000 and
 * swallowed errors). `business_contacts.email` is stored trimmed and lower-cased (the
 * `business_contacts_email_normalised` check constraint), so the addresses are normalised the
 * same way and matched with chunked `in` filters on the unique `email` index.
 *
 * Gated on marketing:create, the permission `importBusinessContacts` checks: only someone who
 * may run the import needs the preview. Returns only addresses the caller sent in.
 */
export async function findExistingBusinessContactEmails(
  input: unknown,
): Promise<ActionResult<string[]>> {
  try {
    const { user } = await getCurrentUser()
    if (!user) return { error: 'Unauthorized' }
    if (!(await checkUserPermission('marketing', 'create', user.id))) {
      return { error: 'Insufficient permissions' }
    }

    const parsed = emailsSchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.errors[0]?.message ?? 'Invalid addresses' }

    const emails = Array.from(
      new Set(parsed.data.map((email) => email.trim().toLowerCase()).filter(Boolean)),
    )
    if (emails.length === 0) return { success: true, data: [] }

    const supabase = createAdminClient()
    const found = new Set<string>()
    for (let start = 0; start < emails.length; start += IN_CHUNK_SIZE) {
      const part = emails.slice(start, start + IN_CHUNK_SIZE)
      const { data, error } = await supabase.from('business_contacts').select('email').in('email', part)
      if (error) throw new Error(error.message)
      for (const row of data ?? []) found.add(row.email)
    }

    return { success: true, data: Array.from(found) }
  } catch (error) {
    console.error('Failed to check existing business contacts:', error)
    return { error: 'Could not check which contacts already exist' }
  }
}
