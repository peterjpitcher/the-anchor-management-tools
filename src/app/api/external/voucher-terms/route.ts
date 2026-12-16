// GET /api/external/voucher-terms (A19, W1): what the website's /voucher-terms page shows. The terms in
// force (every clause, in full), each active voucher type's full entitlement, and any older terms version
// still carried by an issued voucher. All text is plain, entities decoded. Read with the website's API key
// and the same `read:menu` scope the menu route uses, so no new grant is needed.
import { NextRequest } from 'next/server'
import { createApiResponse, createErrorResponse, withApiAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { decodeHtmlEntities, parseEntitlementHtml } from '@/lib/vouchers/html-text'
import { prizeFromCopy } from '@/lib/vouchers/slip'

export const dynamic = 'force-dynamic'

interface ClauseRow {
  heading?: unknown
  body?: unknown
}

function plainClauses(raw: unknown): Array<{ heading: string; body: string }> {
  if (!Array.isArray(raw)) return []
  return (raw as ClauseRow[]).flatMap((clause) =>
    typeof clause?.heading === 'string' && typeof clause?.body === 'string'
      ? [{ heading: decodeHtmlEntities(clause.heading), body: decodeHtmlEntities(clause.body) }]
      : []
  )
}

export async function GET(request: NextRequest) {
  return withApiAuth(async () => {
    const supabase = createAdminClient()

    // Newest first, in the order batch generation uses to pick the version a card carries.
    const { data: versions, error: versionsError } = await supabase
      .from('terms_versions')
      .select('version, effective_from, clauses')
      .order('effective_from', { ascending: false })
      .order('created_at', { ascending: false })
    if (versionsError) {
      return createErrorResponse('Failed to fetch the voucher terms', 'DATABASE_ERROR', 500)
    }
    const [current, ...older] = versions ?? []
    if (!current) {
      return createErrorResponse('No voucher terms are published', 'NOT_FOUND', 404)
    }

    const { data: typeRows, error: typesError } = await supabase
      .from('voucher_types')
      .select('id, cover_title, copy, entitlement_html, sort_order')
      .eq('active', true)
      .order('sort_order', { ascending: true })
    if (typesError) {
      return createErrorResponse('Failed to fetch the voucher types', 'DATABASE_ERROR', 500)
    }

    // An older version is shown only while an issued voucher still carries it.
    const carried = await Promise.all(
      older.map(async (row) => {
        const { data, error } = await supabase
          .from('vouchers')
          .select('id')
          .eq('terms_version', row.version)
          .eq('status', 'issued')
          .limit(1)
        return { row, error, carried: (data ?? []).length > 0 }
      })
    )
    if (carried.some((entry) => entry.error)) {
      return createErrorResponse('Failed to fetch the older voucher terms', 'DATABASE_ERROR', 500)
    }

    return createApiResponse({
      data: {
        version: current.version,
        effectiveFrom: current.effective_from,
        clauses: plainClauses(current.clauses),
        types: (typeRows ?? []).map((type) => ({
          id: type.id,
          title: decodeHtmlEntities(type.cover_title).trim(),
          prize: prizeFromCopy(type.copy) ?? decodeHtmlEntities(type.cover_title).trim(),
          entitlement: parseEntitlementHtml(type.entitlement_html),
        })),
        olderVersions: carried
          .filter((entry) => entry.carried)
          .map((entry) => ({
            version: entry.row.version,
            effectiveFrom: entry.row.effective_from,
            clauses: plainClauses(entry.row.clauses),
          })),
      },
      success: true,
    })
  }, ['read:menu'], request)
}

export async function OPTIONS() {
  return createApiResponse({}, 200)
}
