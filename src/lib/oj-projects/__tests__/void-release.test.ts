import { describe, expect, it } from 'vitest'
import { argsOf, createRecordingSupabase, inValues } from '../../../../tests/mocks/recordingSupabase'
import { countOjRowsHeldByRunsForInvoice, releaseOjRowsHeldByRunsForVoidedInvoice } from '../void-release'

describe('releasing rows a billing run holds for a voided invoice', () => {
  it('puts the run-held rows back in the queue and unlinks the run from the void invoice', async () => {
    const db = createRecordingSupabase({
      tables: {
        oj_billing_runs: (query) =>
          argsOf(query, 'update').length > 0 ? { data: null, error: null } : { data: [{ id: 'run-1' }], error: null },
      },
    })

    const result = await releaseOjRowsHeldByRunsForVoidedInvoice(db.client as any, 'invoice-1')

    expect(result).toEqual({ success: true })
    for (const table of ['oj_entries', 'oj_recurring_charge_instances']) {
      const update = db.queries.find((query) => query.table === table)!
      expect(argsOf(update, 'update')[0][0]).toMatchObject({ status: 'unbilled', billing_run_id: null, invoice_id: null })
      expect(inValues(update, 'billing_run_id')).toEqual(['run-1'])
      expect(argsOf(update, 'eq')).toContainEqual(['status', 'billing_pending'])
    }
    const runUpdate = db.queries.filter((query) => query.table === 'oj_billing_runs')[1]
    expect(argsOf(runUpdate, 'update')[0][0]).toMatchObject({ invoice_id: null })
    expect(argsOf(runUpdate, 'eq')).toContainEqual(['invoice_id', 'invoice-1'])
  })

  it('touches nothing when no run holds the invoice', async () => {
    const db = createRecordingSupabase({ tables: { oj_billing_runs: () => ({ data: [], error: null }) } })

    expect(await releaseOjRowsHeldByRunsForVoidedInvoice(db.client as any, 'invoice-1')).toEqual({ success: true })
    expect(db.queries.map((query) => query.table)).toEqual(['oj_billing_runs'])
  })

  it('counts the rows still locked by a run holding the invoice', async () => {
    const db = createRecordingSupabase({
      tables: {
        oj_billing_runs: () => ({ data: [{ id: 'run-1' }], error: null }),
        oj_entries: () => ({ count: 2, error: null }),
        oj_recurring_charge_instances: () => ({ count: 1, error: null }),
      },
    })

    expect(await countOjRowsHeldByRunsForInvoice(db.client as any, 'invoice-1')).toEqual({ count: 3 })
  })
})
