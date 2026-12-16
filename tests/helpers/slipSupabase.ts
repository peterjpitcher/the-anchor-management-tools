// A recording fake of the Supabase client for the voucher slip route tests (A19). Every query chain is
// recorded as one call (table, operation, columns, values, filters) and answered by a responder the test
// supplies, so a test can assert what was asked as well as what came back. Never reaches a database.

export interface FakeCall {
  table: string
  op: 'select' | 'update' | 'insert'
  columns: string
  values: unknown
  filters: Array<[string, string, unknown]>
  order: Array<[string, unknown]>
  limit: number | null
  single: boolean
}

export type FakeAnswer = { data: unknown; error: unknown }
export type Responder = (call: FakeCall) => FakeAnswer

export interface FakeRpcCall {
  name: string
  args: Record<string, unknown>
}

export function createSlipSupabase(options: {
  calls: FakeCall[]
  rpcCalls: FakeRpcCall[]
  respond: Responder
  rpc: (name: string, args: Record<string, unknown>) => FakeAnswer
}): Record<string, unknown> {
  return {
    from: (table: string) => {
      const call: FakeCall = { table, op: 'select', columns: '', values: null, filters: [], order: [], limit: null, single: false }
      const answer = (): FakeAnswer => {
        options.calls.push(call)
        return options.respond(call)
      }
      const query: Record<string, unknown> = {}
      const filter = (name: string) => (column: string, value: unknown): unknown => {
        call.filters.push([name, column, value])
        return query
      }
      query.select = (columns?: string) => {
        if (columns !== undefined) call.columns = columns
        return query
      }
      query.update = (values: unknown) => {
        call.op = 'update'
        call.values = values
        return query
      }
      query.insert = (values: unknown) => {
        call.op = 'insert'
        call.values = values
        return query
      }
      for (const name of ['eq', 'neq', 'in', 'lt', 'gte', 'ilike', 'not']) {
        query[name] = name === 'not'
          ? (column: string, operator: string, value: unknown) => {
              call.filters.push(['not', `${column} ${operator}`, value])
              return query
            }
          : filter(name)
      }
      // .or(expression): recorded with the whole expression as its column.
      query.or = (expression: string) => {
        call.filters.push(['or', expression, null])
        return query
      }
      query.order = (column: string, opts?: unknown) => {
        call.order.push([column, opts])
        return query
      }
      query.limit = (count: number) => {
        call.limit = count
        return query
      }
      query.maybeSingle = async () => {
        call.single = true
        const result = answer()
        const data = Array.isArray(result.data) ? (result.data[0] ?? null) : result.data
        return { data, error: result.error }
      }
      query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(answer()).then(resolve, reject)
      return query
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      options.rpcCalls.push({ name, args })
      return options.rpc(name, args)
    },
  }
}

/** The key rows the till key guard reads. */
export const keyState = { rows: [] as Array<Record<string, unknown>> }

/** An admin client that answers only the API key and usage tables, as the real guard needs them. */
export function keyOnlyAdminClient(extra?: (table: string) => unknown): Record<string, unknown> {
  return {
    from: (table: string) => {
      if (table === 'api_keys') {
        const lookup: Record<string, unknown> = {}
        lookup.select = () => lookup
        lookup.eq = () => lookup
        lookup.then = (resolve: (value: unknown) => unknown) => resolve({ data: keyState.rows, error: null })
        const touch: Record<string, unknown> = {}
        touch.eq = () => touch
        touch.select = () => touch
        touch.maybeSingle = async () => ({ data: { id: 'key-1' }, error: null })
        return { select: () => lookup, update: () => touch }
      }
      if (table === 'api_usage') {
        const count: Record<string, unknown> = {}
        count.eq = () => count
        count.gte = () => count
        count.then = (resolve: (value: unknown) => unknown) => resolve({ count: 0, error: null })
        return { select: () => count, insert: async () => ({ error: null }) }
      }
      const other = extra?.(table)
      if (other) return other
      throw new Error(`Unexpected table in test: ${table}`)
    },
  }
}
