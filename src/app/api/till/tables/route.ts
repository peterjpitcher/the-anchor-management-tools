import { NextRequest } from 'next/server'
import { createApiResponse, createErrorResponse, withTillTablesAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { logger } from '@/lib/logger'

// GET /api/till/tables
//
// The till (OJ-EPOS) syncs the pub's tables: spec part 2 section 15.5. Called server to server
// with the till's own key, which must hold `read:till_tables` by name; the '*' wildcard does not
// open it. The body is never cached.
//
// Every row of `tables` is sent, inactive ones too (`is_active: false`), so the till can retire a
// table it knows rather than guess. `area_name` is `table_areas.name` through `area_id`, falling
// back to the legacy `area` text, else null. A failed read is a 500, never a partial list.

type Db = ReturnType<typeof createAdminClient>

interface TableRow {
  id: string
  table_number: string
  name: string | null
  capacity: number | null
  area: string | null
  area_id: string | null
  is_active: boolean | null
}

interface AreaRow {
  id: string
  name: string | null
}

interface TillTable {
  id: string
  table_number: string
  name: string | null
  capacity: number | null
  area_id: string | null
  area_name: string | null
  is_active: boolean
}

class TillTablesReadError extends Error {
  constructor(readonly what: string, readonly cause: { code?: string; message?: string }) {
    super(`Could not read ${what}: ${cause.message ?? 'unknown error'}`)
    this.name = 'TillTablesReadError'
  }
}

function clean(value: string | null | undefined): string | null {
  const text = (value ?? '').trim()
  return text === '' ? null : text
}

/** Every page of a read, or a TillTablesReadError naming the table. */
async function readAll<T>(
  table: string,
  runPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { code?: string; message: string } | null }>,
): Promise<T[]> {
  let failure: { code?: string; message: string } | null = null
  try {
    return await fetchAllRows<T>(
      async (from, to) => {
        const result = await runPage(from, to)
        if (result.error) failure = result.error
        return result
      },
      { label: `till tables ${table}` },
    )
  } catch (error) {
    throw new TillTablesReadError(table, failure ?? { message: error instanceof Error ? error.message : String(error) })
  }
}

async function loadTables(db: Db): Promise<TillTable[]> {
  const [tables, areas] = await Promise.all([
    readAll<TableRow>('tables', (from, to) =>
      db
        .from('tables')
        .select('id, table_number, name, capacity, area, area_id, is_active')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAll<AreaRow>('table_areas', (from, to) =>
      db.from('table_areas').select('id, name').order('id', { ascending: true }).range(from, to),
    ),
  ])

  const areaNames = new Map(areas.map((area) => [area.id, clean(area.name)]))

  return tables
    .map((row) => ({
      id: row.id,
      table_number: row.table_number,
      name: row.name,
      capacity: row.capacity,
      area_id: row.area_id,
      area_name: (row.area_id ? areaNames.get(row.area_id) : null) ?? clean(row.area),
      // The column is nullable; only an explicit false retires a table.
      is_active: row.is_active !== false,
    }))
    .sort(
      (a, b) =>
        a.table_number.localeCompare(b.table_number, 'en-GB', { numeric: true }) || a.id.localeCompare(b.id),
    )
}

export async function GET(request: NextRequest) {
  return withTillTablesAuth(request, '/api/till/tables', async () => {
    try {
      const tables = await loadTables(createAdminClient())
      return createApiResponse({ generated_at: new Date().toISOString(), tables }, 200, {}, 'GET', 'private')
    } catch (error) {
      logger.error('Failed to load the till tables list', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: {
          table: error instanceof TillTablesReadError ? error.what : undefined,
          code: error instanceof TillTablesReadError ? error.cause.code : undefined,
        },
      })
      return createErrorResponse('Could not load the tables list', 'INTERNAL_ERROR', 500)
    }
  })
}
