import { NextRequest } from 'next/server'
import { hashSigningToken } from '@/lib/signing/tokens'

/**
 * An in-memory stand-in for the Supabase admin client, shared by the uploaded-document signer
 * tests. It HONOURS `.eq()` filters over real rows, so a query that forgot its party or document
 * filter really does read or write someone else's row here, which a queued-response mock would
 * never show. It also copies the two database rules these routes lean on: the signing_fields
 * trigger (a value cannot change once the person has signed or the document is closed) and the
 * document status moving to part_signed or completed when a signature lands.
 */

type Row = Record<string, unknown>
type Tables = Record<'signing_parties' | 'signing_documents' | 'signing_fields' | 'signing_events', Row[]>

export interface World {
  tables: Tables
  storage: Map<string, Buffer>
  rpcCalls: Array<{ name: string; params: Record<string, unknown> }>
  /** Overrides what the signing function answers. Return undefined to use the built-in behaviour. */
  rpcOverride: ((params: Record<string, unknown>) => unknown) | null
  /** Runs after each signing_fields update has been applied (to simulate a write landing in between). */
  afterFieldUpdate: ((fieldId: string) => void) | null
  fail: {
    fieldsSelect: boolean
    fieldsUpdate: boolean
    eventInsert: boolean
    partiesSelect: boolean
    upload: boolean
    download: boolean
    rpc: boolean
  }
}

export const IDS = {
  series: '11111111-1111-4111-8111-111111111111',
  doc: '22222222-2222-4222-8222-222222222222',
  otherDoc: '33333333-3333-4333-8333-333333333333',
  owner: 'aaaaaaaa-0000-4000-8000-000000000001',
  signerA: 'aaaaaaaa-0000-4000-8000-000000000002',
  signerB: 'aaaaaaaa-0000-4000-8000-000000000003',
  signerC: 'aaaaaaaa-0000-4000-8000-000000000004',
  ownerText: 'bbbbbbbb-0000-4000-8000-000000000001',
  aText: 'bbbbbbbb-0000-4000-8000-000000000002',
  aTick: 'bbbbbbbb-0000-4000-8000-000000000003',
  aSignature: 'bbbbbbbb-0000-4000-8000-000000000004',
  aName: 'bbbbbbbb-0000-4000-8000-000000000005',
  aDate: 'bbbbbbbb-0000-4000-8000-000000000006',
  bText: 'bbbbbbbb-0000-4000-8000-000000000007',
  bSignature: 'bbbbbbbb-0000-4000-8000-000000000008',
  cText: 'bbbbbbbb-0000-4000-8000-000000000009',
  missing: 'bbbbbbbb-0000-4000-8000-0000000000ff',
} as const

export const TOKENS = {
  a: 'A'.repeat(43),
  b: 'B'.repeat(43),
  c: 'C'.repeat(43),
  unknown: 'Z'.repeat(43),
} as const

const FUTURE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()

function party(id: string, document: string, name: string, token: string | null, extra: Row = {}): Row {
  return {
    id,
    document_id: document,
    role: 'client',
    name,
    email: `${name.toLowerCase()}@example.test`,
    hashed_token: token ? hashSigningToken(token) : null,
    token_expires_at: FUTURE,
    identity_check: 'none',
    identity_check_failures: 0,
    identity_checked_at: null,
    witnessed_by: null,
    status: 'pending',
    first_opened_at: null,
    document_viewed_at: new Date().toISOString(),
    signing_for_company: false,
    company_name: null,
    job_title: null,
    authority_confirmed: false,
    created_at: '2026-12-04T10:00:00Z',
    ...extra,
  }
}

function field(id: string, document: string, partyId: string, type: string, extra: Row = {}): Row {
  return {
    id,
    document_id: document,
    party_id: partyId,
    type,
    label: type === 'text' ? 'Company number' : null,
    required: false,
    page: 1,
    x: 0.1,
    y: 0.2,
    width: 0.3,
    height: 0.05,
    value: null,
    filled_at: null,
    created_at: '2026-12-04T10:00:00Z',
    ...extra,
  }
}

function seed(): Tables {
  const document = (id: string, extra: Row = {}): Row => ({
    id,
    kind: 'uploaded_document',
    mode: 'sign',
    brand: 'staff',
    title: 'Retainer agreement',
    subject_type: 'signing_upload',
    subject_id: IDS.series,
    status: 'part_signed',
    expires_at: FUTURE,
    context: {},
    ...extra,
  })
  return {
    signing_documents: [document(IDS.doc), document(IDS.otherDoc, { subject_id: '44444444-4444-4444-8444-444444444444' })],
    signing_parties: [
      party(IDS.owner, IDS.doc, 'Owner', null, { role: 'company', status: 'signed' }),
      party(IDS.signerA, IDS.doc, 'Alice', TOKENS.a),
      party(IDS.signerB, IDS.doc, 'Bob', TOKENS.b),
      party(IDS.signerC, IDS.otherDoc, 'Carol', TOKENS.c),
    ],
    signing_fields: [
      field(IDS.ownerText, IDS.doc, IDS.owner, 'text', { value: 'Owner Ltd', filled_at: '2026-12-04T10:00:00Z' }),
      field(IDS.aText, IDS.doc, IDS.signerA, 'text', { required: true }),
      field(IDS.aTick, IDS.doc, IDS.signerA, 'checkbox', { label: null }),
      field(IDS.aSignature, IDS.doc, IDS.signerA, 'signature', { required: true }),
      field(IDS.aName, IDS.doc, IDS.signerA, 'full_name'),
      field(IDS.aDate, IDS.doc, IDS.signerA, 'date_signed'),
      field(IDS.bText, IDS.doc, IDS.signerB, 'text', { value: 'Bob private answer' }),
      field(IDS.bSignature, IDS.doc, IDS.signerB, 'signature'),
      field(IDS.cText, IDS.otherDoc, IDS.signerC, 'text', { value: 'Carol private answer' }),
    ],
    signing_events: [],
  }
}

export const world: World = {
  tables: seed(),
  storage: new Map(),
  rpcCalls: [],
  rpcOverride: null,
  afterFieldUpdate: null,
  fail: {
    fieldsSelect: false,
    fieldsUpdate: false,
    eventInsert: false,
    partiesSelect: false,
    upload: false,
    download: false,
    rpc: false,
  },
}

export function resetWorld(): void {
  world.tables = seed()
  world.storage = new Map()
  world.rpcCalls = []
  world.rpcOverride = null
  world.afterFieldUpdate = null
  for (const key of Object.keys(world.fail) as Array<keyof World['fail']>) world.fail[key] = false
}

export function rowOf(table: keyof Tables, id: string): Row {
  const found = world.tables[table].find((row) => row.id === id)
  if (!found) throw new Error(`No ${table} row ${id}`)
  return found
}

type Mode = 'select' | 'update' | 'insert'
interface Result { data: unknown; error: { message: string; code?: string } | null }

class Query implements PromiseLike<Result> {
  private mode: Mode = 'select'
  private filters: Array<[string, unknown]> = []
  private patch: Row = {}
  private inserted: Row = {}
  private columns = '*'
  private orders: Array<[string, boolean]> = []
  private nulls: string[] = []
  private atMost: Array<[string, string]> = []

  constructor(private readonly table: keyof Tables) {}

  select(columns = '*'): this {
    this.columns = columns
    return this
  }
  update(patch: Row): this {
    this.mode = 'update'
    this.patch = patch
    return this
  }
  insert(row: Row): this {
    this.mode = 'insert'
    this.inserted = row
    return this
  }
  eq(column: string, value: unknown): this {
    this.filters.push([column, value])
    return this
  }
  /**
   * PostgREST fails a logic-tree filter (`or`) over a column that is not returned by a mutation
   * ("column signing_fields.filled_at does not exist", seen in production). So the fake refuses it
   * outright: the autosave guard must be written with `is` and `lte`, never `or`.
   */
  or(expression: string): this {
    throw new Error(`or() is not allowed on a mutation filter (PostgREST rejects it): ${expression}`)
  }
  is(column: string, value: null): this {
    if (value !== null) throw new Error('Only is(column, null) is understood')
    this.nulls.push(column)
    return this
  }
  lte(column: string, value: string): this {
    this.atMost.push([column, value])
    return this
  }
  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push([column, options?.ascending !== false])
    return this
  }
  async maybeSingle(): Promise<Result> {
    const result = this.run()
    if (result.error) return result
    const rows = result.data as Row[]
    return { data: rows[0] ?? null, error: null }
  }
  then<T1 = Result, T2 = never>(
    onfulfilled?: ((value: Result) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
  ): PromiseLike<T1 | T2> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected)
  }

  private project(row: Row): Row {
    if (this.columns === '*') return { ...row }
    const picked: Row = {}
    for (const column of this.columns.split(',').map((c) => c.trim())) picked[column] = row[column]
    return picked
  }

  private matches(row: Row): boolean {
    for (const column of this.nulls) if (row[column] !== null && row[column] !== undefined) return false
    for (const [column, limit] of this.atMost) {
      const value = row[column]
      if (value === null || value === undefined) return false
      if (!(new Date(String(value)).getTime() <= new Date(limit).getTime())) return false
    }
    return this.filters.every(([column, value]) => row[column] === value)
  }

  private run(): Result {
    const rows = world.tables[this.table]
    if (this.mode === 'insert') {
      if (this.table === 'signing_events' && world.fail.eventInsert) return { data: null, error: { message: 'event insert failed' } }
      rows.push({ ...this.inserted })
      return { data: null, error: null }
    }
    if (this.mode === 'update') {
      if (this.table === 'signing_fields' && world.fail.fieldsUpdate) return { data: null, error: { message: 'update failed' } }
      const hits = rows.filter((row) => this.matches(row))
      if (this.table === 'signing_fields') {
        for (const hit of hits) {
          const owner = world.tables.signing_parties.find((p) => p.id === hit.party_id)
          const document = world.tables.signing_documents.find((d) => d.id === hit.document_id)
          const open = owner?.status === 'pending' && ['sent', 'part_signed'].includes(String(document?.status))
          if (!open) {
            return { data: null, error: { code: '23001', message: 'signing_fields: the value cannot change once the person has signed or the document is closed' } }
          }
        }
      }
      for (const hit of hits) Object.assign(hit, this.patch)
      if (this.table === 'signing_fields') for (const hit of hits) world.afterFieldUpdate?.(String(hit.id))
      return { data: hits.map((hit) => this.project(hit)), error: null }
    }
    if (this.table === 'signing_fields' && world.fail.fieldsSelect) return { data: null, error: { message: 'select failed' } }
    if (this.table === 'signing_parties' && world.fail.partiesSelect) return { data: null, error: { message: 'select failed' } }
    let hits = rows.filter((row) => this.matches(row))
    for (const [column, ascending] of [...this.orders].reverse()) {
      hits = [...hits].sort((a, b) => {
        const left = Number(a[column])
        const right = Number(b[column])
        return ascending ? left - right : right - left
      })
    }
    return { data: hits.map((hit) => this.project(hit)), error: null }
  }
}

function builtInRpc(params: Record<string, unknown>): unknown {
  const partyRow = world.tables.signing_parties.find((p) => p.id === params.p_party_id)
  if (!partyRow) return { ok: false, reason: 'not_found' }
  const documentRow = world.tables.signing_documents.find((d) => d.id === partyRow.document_id)
  if (!documentRow || partyRow.status !== 'pending') return { ok: false, reason: 'already_signed' }
  partyRow.status = 'signed'
  const left = world.tables.signing_parties.filter((p) => p.document_id === documentRow.id && p.status === 'pending')
  documentRow.status = left.length === 0 ? 'completed' : 'part_signed'
  return { ok: true, document_id: documentRow.id, document_status: documentRow.status, completed: left.length === 0 }
}

export function makeAdmin(): unknown {
  return {
    from: (table: keyof Tables) => new Query(table),
    rpc: async (name: string, params: Record<string, unknown>): Promise<Result> => {
      world.rpcCalls.push({ name, params })
      if (world.fail.rpc) return { data: null, error: { message: 'rpc failed' } }
      const overridden = world.rpcOverride?.(params)
      return { data: overridden !== undefined ? overridden : builtInRpc(params), error: null }
    },
    storage: {
      from: () => ({
        upload: async (path: string, bytes: Buffer, options: { upsert?: boolean }) => {
          if (world.fail.upload) return { data: null, error: { message: 'storage unavailable', statusCode: '500' } }
          if (world.storage.has(path) && !options.upsert) return { data: null, error: { message: 'already exists', statusCode: '409' } }
          world.storage.set(path, Buffer.from(bytes))
          return { data: { path }, error: null }
        },
        download: async (path: string) => {
          if (world.fail.download) return { data: null, error: { message: 'storage unavailable', statusCode: '500' } }
          const bytes = world.storage.get(path)
          if (!bytes) return { data: null, error: { message: 'Object not found', statusCode: '404' } }
          return { data: { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }, error: null }
        },
      }),
    },
  }
}

export function request(
  method: string,
  token: string,
  path: string,
  options: { json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {}
): NextRequest {
  const headers: Record<string, string> = {
    'x-forwarded-for': '203.0.113.9',
    'user-agent': 'test-agent',
    ...(options.json !== undefined ? { 'content-type': 'application/json' } : {}),
    ...options.headers,
  }
  return new NextRequest(`https://management.example.test/api/sign/${token}/${path}`, {
    method,
    headers,
    body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
  })
}

export const throttleOk = { allowed: true, retryAfterSeconds: 0, remaining: 9 }
