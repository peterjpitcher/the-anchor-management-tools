import { describe, expect, it, vi } from 'vitest'
import {
  buildLateAdditionFiles,
  buildPackItems,
  markPackSent,
  recordDraftPack,
  selectableQuarters,
} from '@/services/receipts/receiptPacks'
import type { LateChangeRow } from '@/lib/receipts/packs'

type Row = Record<string, any>

/** A chainable stand-in for the admin client that records what it was asked to do. */
function makeClient(script: {
  insertPackError?: boolean
  itemErrorOnChunk?: number
  packRow?: Row | null
  sentOverlap?: Row[]
  updateResult?: { data: Row | null; error: Row | null }
}) {
  const log: Array<{ table: string; op: string; payload?: unknown; filters: Array<[string, unknown]> }> = []
  let itemChunks = 0
  const client = {
    from(table: string) {
      const entry = { table, op: 'select', payload: undefined as unknown, filters: [] as Array<[string, unknown]> }
      log.push(entry)
      const chain: Row = {}
      for (const m of ['eq', 'lte', 'gte', 'order', 'limit', 'select', 'in']) {
        chain[m] = (...args: unknown[]) => {
          if (['eq', 'lte', 'gte'].includes(m)) entry.filters.push([m + ':' + String(args[0]), args[1]])
          return chain
        }
      }
      chain.insert = (payload: unknown) => {
        entry.op = 'insert'
        entry.payload = payload
        return chain
      }
      chain.delete = () => {
        entry.op = 'delete'
        return chain
      }
      chain.update = (payload: unknown) => {
        entry.op = 'update'
        entry.payload = payload
        return chain
      }
      const result = () => {
        if (table === 'receipt_packs' && entry.op === 'insert') {
          return script.insertPackError ? { data: null, error: { message: 'boom' } } : { data: { id: 'new-pack' }, error: null }
        }
        if (table === 'receipt_pack_items' && entry.op === 'insert') {
          itemChunks += 1
          return script.itemErrorOnChunk === itemChunks ? { data: null, error: { message: 'bad chunk' } } : { data: null, error: null }
        }
        if (table === 'receipt_packs' && entry.op === 'update') return script.updateResult ?? { data: null, error: null }
        if (table === 'receipt_packs' && entry.op === 'select') {
          const isOverlapCheck = entry.filters.some(([key]) => key === 'lte:period_start')
          return { data: isOverlapCheck ? (script.sentOverlap ?? []) : script.packRow, error: null }
        }
        return { data: null, error: null }
      }
      chain.maybeSingle = () => Promise.resolve(result())
      chain.single = () => Promise.resolve(result())
      chain.then = (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve, reject)
      return chain
    },
  }
  return { client: client as never, log }
}

function payment(id: string, files: Row[] = [], overrides: Row = {}): Row {
  return {
    id,
    transaction_date: '2026-11-02',
    details: `PAY ${id}`,
    amount_in: null,
    amount_out: 10,
    amount_total: null,
    status: files.length ? 'completed' : 'pending',
    expense_category: null,
    completed_reason: null,
    receipt_files: files,
    ...overrides,
  }
}

const lateRow = (overrides: Partial<LateChangeRow> = {}): LateChangeRow => ({
  transaction_id: 'late-1',
  transaction_date: '2026-09-02',
  details: 'LATE',
  amount: 5,
  status: 'completed',
  expense_category: 'Sundries',
  completed_reason: null,
  file_ids: ['b', 'a'],
  previous_pack_id: 'old',
  previous_status: 'pending',
  previous_expense_category: 'Sundries',
  previous_completed_reason: null,
  previous_file_ids: [],
  previous_file_names: [],
  is_new: false,
  is_removed: false,
  ...overrides,
})

describe('buildPackItems', () => {
  it('stores raw values with files sorted by id, and leaves out a file that could not be shipped', () => {
    const items = buildPackItems('pk', {
      payments: [payment('p1', [{ id: 'f2', file_name: 'two.pdf' }, { id: 'f1', file_name: 'one.pdf' }, { id: 'f3', file_name: 'x.pdf' }]) as never],
      missingFileIds: new Set(['f3']),
      lateRows: [],
      latePayments: new Map(),
    })
    expect(items[0]).toMatchObject({ section: 'quarter', status: 'completed', expense_category: null, file_ids: ['f1', 'f2'], file_names: ['one.pdf', 'two.pdf'] })
  })

  it('records a late payment with its full current file set, and a deleted one as removed', () => {
    const items = buildPackItems('pk', {
      payments: [],
      missingFileIds: new Set(),
      lateRows: [lateRow(), lateRow({ transaction_id: 'gone', is_removed: true, status: null, file_ids: [] })],
      latePayments: new Map([['late-1', payment('late-1', [{ id: 'a', file_name: 'a.pdf' }, { id: 'b', file_name: 'b.pdf' }]) as never]]),
    })
    expect(items[0]).toMatchObject({ section: 'late', file_ids: ['a', 'b'], file_names: ['a.pdf', 'b.pdf'], change_summary: 'Receipt added; was Outstanding' })
    expect(items[1]).toMatchObject({ transaction_id: 'gone', status: 'removed', file_ids: [] })
  })
})

describe('buildLateAdditionFiles', () => {
  it('names only the files the accountant did not have, in the Late additions folder', () => {
    const files = buildLateAdditionFiles(
      [lateRow({ file_ids: ['a', 'b'], previous_file_ids: ['a'] })],
      new Map([['late-1', payment('late-1', [{ id: 'a', file_name: 'a.pdf', storage_path: 's/a' }, { id: 'b', file_name: 'b.pdf', storage_path: 's/b' }]) as never]])
    )
    expect(files.map((file) => file.fileId)).toEqual(['b'])
    expect(files[0].zipPath.startsWith('Late additions/')).toBe(true)
  })
})

describe('selectableQuarters', () => {
  it('leaves out quarters already sent and marks the next one', () => {
    const sent = [{ periodStart: '2020-01-01', periodEnd: '2026-09-30' }]
    const options = selectableQuarters(sent, { year: 2026, quarter: 4 }, new Date('2026-12-16T10:00:00Z'))
    expect(options.map((option) => option.label)).toEqual(['Q4 2026'])
    expect(options[0].isNext).toBe(true)
  })
})

describe('recordDraftPack', () => {
  it('replaces the earlier draft for the quarter, then writes the pack and its items', async () => {
    const { client, log } = makeClient({})
    const result = await recordDraftPack(client, {
      quarter: { year: 2026, quarter: 4 },
      payments: [payment('p1') as never],
      missingFileIds: new Set(),
      lateRows: [lateRow()],
      latePayments: new Map(),
      isFull: true,
      userId: 'u1',
    })
    expect(result.packId).toBe('new-pack')
    const [del, ins, items] = log
    expect(del).toMatchObject({ table: 'receipt_packs', op: 'delete' })
    expect(del.filters).toEqual(
      expect.arrayContaining([['eq:status', 'draft'], ['eq:period_start', '2026-10-01'], ['eq:period_end', '2026-12-31']])
    )
    expect(ins.payload).toMatchObject({ status: 'draft', label: 'Q4 2026', is_full: true, quarter_count: 1, late_count: 1, created_by: 'u1' })
    expect((items.payload as unknown[]).length).toBe(2)
  })

  it('writes items in chunks of 500', async () => {
    const { client, log } = makeClient({})
    const payments = Array.from({ length: 1100 }, (_, index) => payment(`p${index}`) as never)
    await recordDraftPack(client, { quarter: { year: 2026, quarter: 4 }, payments, missingFileIds: new Set(), lateRows: [], latePayments: new Map(), isFull: true, userId: null })
    const chunks = log.filter((entry) => entry.table === 'receipt_pack_items').map((entry) => (entry.payload as unknown[]).length)
    expect(chunks).toEqual([500, 500, 100])
  })

  it('removes a half-written draft when an item chunk fails', async () => {
    const { client, log } = makeClient({ itemErrorOnChunk: 1 })
    await expect(
      recordDraftPack(client, { quarter: { year: 2026, quarter: 4 }, payments: [payment('p1') as never], missingFileIds: new Set(), lateRows: [], latePayments: new Map(), isFull: true, userId: null })
    ).rejects.toThrow(/bad chunk/)
    const last = log.at(-1)
    expect(last).toMatchObject({ table: 'receipt_packs', op: 'delete' })
    expect(last?.filters).toEqual([['eq:id', 'new-pack']])
  })

  it('throws when the pack row cannot be saved', async () => {
    const { client } = makeClient({ insertPackError: true })
    await expect(
      recordDraftPack(client, { quarter: { year: 2026, quarter: 4 }, payments: [], missingFileIds: new Set(), lateRows: [], latePayments: new Map(), isFull: true, userId: null })
    ).rejects.toThrow(/boom/)
  })
})

describe('markPackSent', () => {
  const draft = { status: 'draft', is_full: true, period_start: '2026-10-01', period_end: '2026-12-31', label: 'Q4 2026' }

  it('marks a full draft sent and returns the period end', async () => {
    const { client, log } = makeClient({ packRow: draft, updateResult: { data: { period_end: '2026-12-31', label: 'Q4 2026' }, error: null } })
    const result = await markPackSent(client, 'pk', 'u1')
    expect(result).toEqual({ success: true, periodEnd: '2026-12-31', label: 'Q4 2026' })
    const update = log.find((entry) => entry.op === 'update')
    expect(update?.payload).toMatchObject({ status: 'sent', sent_by: 'u1' })
    expect(update?.filters).toEqual(expect.arrayContaining([['eq:status', 'draft'], ['eq:is_full', true]]))
  })

  it('refuses a pack that is not full', async () => {
    const { client, log } = makeClient({ packRow: { ...draft, is_full: false } })
    const result = await markPackSent(client, 'pk', 'u1')
    expect(result).toMatchObject({ success: false })
    expect((result as { error: string }).error).toContain('full pack')
    expect(log.some((entry) => entry.op === 'update')).toBe(false)
  })

  it('refuses a pack that is already sent', async () => {
    const { client } = makeClient({ packRow: { ...draft, status: 'sent' } })
    const result = await markPackSent(client, 'pk', 'u1')
    expect((result as { error: string }).error).toContain('already')
  })

  it('refuses a period that overlaps one already sent', async () => {
    const { client } = makeClient({ packRow: draft, sentOverlap: [{ label: 'x' }] })
    const result = await markPackSent(client, 'pk', 'u1')
    expect((result as { error: string }).error).toContain('already been sent')
  })

  it('maps the unique index error to a plain message', async () => {
    const { client } = makeClient({ packRow: draft, updateResult: { data: null, error: { code: '23505' } } })
    const result = await markPackSent(client, 'pk', 'u1')
    expect(result).toEqual({ success: false, error: 'A pack for this period has already been marked as sent.' })
  })

  it('says so when someone else changed the pack first', async () => {
    const { client } = makeClient({ packRow: draft, updateResult: { data: null, error: null } })
    const result = await markPackSent(client, 'pk', 'u1')
    expect((result as { error: string }).error).toContain('no longer a draft')
  })
})
