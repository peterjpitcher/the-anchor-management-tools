import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Made-up walk-in and anonymised customers are kept out of the places staff count and search
 * customers (BK-082). They were 313 of 1,288 customers and over 40% of "new customers" in 90
 * days. Read from the source: each of these is a query chain against customers that must carry the
 * is_placeholder filter, and a mocked client would answer any filter.
 */
function source(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf8')
}

function customerQueries(text: string): string[] {
  const chains: string[] = []
  for (const match of text.matchAll(/\.from\('customers'\)/g)) {
    chains.push(text.slice(match.index!, match.index! + 400))
  }
  return chains
}

describe('placeholder customers are filtered out', () => {
  it.each([
    // The list's total now comes from its data query (spec C1), so three chains, not four.
    ['the customer list and its counts', 'src/app/actions/customers.ts', 3],
    ['the front-of-house customer search', 'src/app/api/foh/customers/search/route.ts', 1],
    // The dashboard shows only new customers this month, so one chain (December 2026).
    ['the dashboard customer tiles', 'src/app/(authenticated)/dashboard/dashboard-data.ts', 1],
    ['the insights new-customer figures', 'src/lib/insights/sections/customers.ts', 2],
  ])('%s', (_label, file, expected) => {
    const filtered = customerQueries(source(file)).filter((chain) => chain.includes(".eq('is_placeholder', false)"))
    expect(filtered.length).toBeGreaterThanOrEqual(expected)
  })

  it('the customer insights treat placeholders as excluded records', () => {
    const insights = source('src/lib/analytics/customer-insights.ts')
    // Read as excluded ids, so their bookings are left out too...
    expect(insights).toContain(".eq('is_placeholder', true)")
    // ...and kept off the total and the new-customer figures, as the list does.
    const filtered = customerQueries(insights).filter((chain) => chain.includes(".eq('is_placeholder', false)"))
    expect(filtered.length).toBeGreaterThanOrEqual(3)
  })

  it('anonymising a deleted, erased or merged customer marks it a placeholder', () => {
    // 'Delete customer' runs the GDPR erasure path since BK-161, so the flag is set there.
    expect(source('src/services/customers.ts')).toContain('eraseCustomers(')
    expect(source('src/services/gdpr.ts')).toContain('is_placeholder: true')
    expect(source('supabase/migrations/20261027232352_merge_customers.sql')).toContain('is_placeholder = true')
  })
})
