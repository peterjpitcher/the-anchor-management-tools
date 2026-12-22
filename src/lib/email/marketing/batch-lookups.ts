import type { SupabaseClient } from '@supabase/supabase-js'

import type { EmailSuppressionStatus } from '@/lib/email/logging'
import { buildUnsubscribeUrl } from '@/lib/email/unsubscribe'
import { logger } from '@/lib/logger'

/**
 * Reads the marketing cron needs for every recipient, done once per claimed batch instead of
 * once per recipient. A batch of 50 used to cost 100 of these round trips before a single
 * email went out.
 */

type Db = SupabaseClient<any, 'public', any>

interface BatchRecipient {
  email: string
  customer_id: string | null
  contact_id: string | null
}

function normaliseEmail(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * Suppression status for every address in the batch, in one query.
 *
 * Mirrors `getEmailSuppressionStatus` (same normalisation, same table) so the answer is the
 * one `sendEmail` would have read for itself. A failed read marks every address 'unavailable',
 * which the marketing send treats as a refusal (it fails closed), exactly as before.
 */
export async function readSuppressionStatuses(
  db: Db,
  emails: string[],
): Promise<(email: string) => EmailSuppressionStatus> {
  const normalised = [...new Set(emails.map(normaliseEmail).filter(Boolean))]
  if (normalised.length === 0) return () => 'clear'

  try {
    const { data, error } = await db.from('email_suppressions').select('email').in('email', normalised)
    if (error) {
      logger.error('Marketing cron could not read the suppression list for a batch', {
        error: new Error(error.message),
        metadata: { addresses: normalised.length },
      })
      return () => 'unavailable'
    }

    const suppressed = new Set(
      ((data ?? []) as Array<{ email: string | null }>).map((row) => normaliseEmail(row.email ?? '')),
    )
    return (email) => {
      const key = normaliseEmail(email)
      if (!key) return 'clear'
      return suppressed.has(key) ? 'suppressed' : 'clear'
    }
  } catch (error) {
    logger.error('Marketing cron could not read the suppression list for a batch', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return () => 'unavailable'
  }
}

/**
 * The durable unsubscribe URL of every recipient in the batch that already has a token, keyed
 * `customer:<id>` or `contact:<id>`. A recipient missing from the map has no token yet (or the
 * read failed) and the caller mints one through `getOrCreate…UnsubscribeUrl` as before.
 */
export async function readUnsubscribeUrls(db: Db, rows: BatchRecipient[]): Promise<Map<string, string>> {
  const urls = new Map<string, string>()
  const customerIds = [...new Set(rows.map((row) => row.customer_id).filter((id): id is string => Boolean(id)))]
  const contactIds = [
    ...new Set(
      rows.filter((row) => !row.customer_id).map((row) => row.contact_id).filter((id): id is string => Boolean(id)),
    ),
  ]

  const read = async (column: 'customer_id' | 'business_contact_id', ids: string[], prefix: string) => {
    if (ids.length === 0) return
    try {
      const { data, error } = await db.from('email_unsubscribe_tokens').select(`token, ${column}`).in(column, ids)
      if (error) {
        logger.error('Marketing cron could not read unsubscribe tokens for a batch', {
          error: new Error(error.message),
          metadata: { column, count: ids.length },
        })
        return
      }
      for (const row of (data ?? []) as Array<Record<string, string | null>>) {
        const id = row[column]
        if (id && row.token) urls.set(`${prefix}:${id}`, buildUnsubscribeUrl(row.token))
      }
    } catch (error) {
      logger.error('Marketing cron could not read unsubscribe tokens for a batch', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { column },
      })
    }
  }

  await Promise.all([
    read('customer_id', customerIds, 'customer'),
    read('business_contact_id', contactIds, 'contact'),
  ])
  return urls
}

export function unsubscribeUrlKey(row: { customer_id: string | null; contact_id: string | null }): string | null {
  if (row.customer_id) return `customer:${row.customer_id}`
  if (row.contact_id) return `contact:${row.contact_id}`
  return null
}
