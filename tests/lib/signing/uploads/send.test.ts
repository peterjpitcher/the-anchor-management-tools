// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  email: vi.fn(),
  build: vi.fn(),
  alert: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/signing/service', () => ({ sendSigningLinkEmail: mocks.email }))
vi.mock('@/lib/signing/uploads/owner-signed', () => ({ buildOwnerSignedPdf: mocks.build, buildOwnerPreview: vi.fn() }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { readUploadedContext } from '@/lib/signing/uploads/context'
import { formatUploadSignedDate } from '@/lib/signing/uploads/dates'
import { fieldsFingerprint } from '@/lib/signing/uploads/owner-signoff'
import { sendUploadedDocument } from '@/lib/signing/uploads/send'
import { uploadedOwnerAgreementText } from '@/lib/signing/uploads/wording'

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

const USER = { userId: '11111111-1111-4111-8111-111111111111', email: 'owner@example.com' }
const DRAFT_ID = '22222222-2222-4222-8222-222222222222'
const UPLOAD_ID = '33333333-3333-4333-8333-333333333333'
const KEY = '44444444-4444-4444-8444-444444444444'
const UPDATED = '2026-12-04T10:00:00.123456+00:00'
const ORIGINAL = Buffer.from('ORIGINAL-PDF')
const RAW = Buffer.from('RAW-UPLOAD-PDF')
const IMAGE = Buffer.from('OWNER-PNG')
const OWNER_SIGNED_PDF = Buffer.from('OWNER-SIGNED-PDF')
const ORIGINAL_PATH = `signing_upload/${DRAFT_ID}/${UPLOAD_ID}/original.pdf`
const RAW_PATH = `signing_upload/${DRAFT_ID}/${UPLOAD_ID}/uploaded.pdf`
const SAVED_PATH = `signing_upload/user-signatures/${USER.userId}/${sha(IMAGE)}.png`
const EVIDENCE = { ip: null, userAgent: null, city: null, region: null, country: null }

const f = (id: string, recipientKey: string, type: string, extra: Record<string, unknown> = {}) => ({
  id,
  recipientKey,
  type,
  label: null,
  required: false,
  page: 1,
  x: 0.1,
  y: 0.1,
  width: 0.2,
  height: 0.05,
  value: null,
  ...extra,
})
const ID = (n: number): string => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
const baseFields = (): ReturnType<typeof f>[] => [
  f(ID(1), 'owner', 'signature', { required: true }),
  f(ID(2), 'owner', 'date_signed'),
  f(ID(3), 'owner', 'text', { label: 'Company number', required: true, value: '12345678' }),
  f(ID(4), KEY, 'signature', { required: true }),
  f(ID(5), KEY, 'date_signed'),
  f(ID(6), KEY, 'text', { label: 'VAT number', required: true }),
]

/**
 * What PostgREST and Postgres do to a bulk insert, which a plain array fake hides: a key missing
 * from some rows is sent as NULL for those rows (overriding the column default), and NOT NULL
 * then refuses it. Returns the error the database would give, or null.
 */
const NOT_NULL: Record<string, string[]> = {
  signing_parties: ['id', 'document_id', 'role', 'name', 'identity_check', 'identity_check_failures', 'signing_for_company', 'status', 'authority_confirmed', 'reminder_count'],
  signing_fields: ['id', 'document_id', 'party_id', 'type', 'required', 'page', 'x', 'y', 'width', 'height'],
}
function bulkInsertError(table: string, rows: Row[]): { message: string; code: string } | null {
  const keysOf = (row: Row): string => Object.keys(row).filter((key) => row[key] !== undefined).sort().join(',')
  const first = keysOf(rows[0])
  for (const row of rows) {
    if (keysOf(row) !== first) {
      return { code: '23502', message: `${table}: rows in one bulk insert have different keys (the missing ones become NULL): ${first} vs ${keysOf(row)}` }
    }
    for (const column of NOT_NULL[table] ?? []) {
      if (row[column] === null || row[column] === undefined) {
        return { code: '23502', message: `null value in column "${column}" of relation "${table}" violates not-null constraint` }
      }
    }
  }
  return null
}

interface Fail {
  upload?: 'document' | 'image'
  documentInsert?: boolean | 'clash'
  partiesInsert?: boolean
  fieldsInsert?: boolean
  eventInsert?: 'created' | 'sent'
  rpcError?: boolean
  rpcRefused?: boolean
  dateRead?: boolean
  link?: boolean
  linkLostTo?: string | true
  void?: boolean
  latest?: boolean
  voidEarlier?: boolean
}

type Row = Record<string, unknown>

function makeWorld() {
  const log: string[] = []
  const objects = new Map<string, Buffer>([
    [ORIGINAL_PATH, ORIGINAL],
    [RAW_PATH, RAW],
    [SAVED_PATH, IMAGE],
  ])
  const removed: string[][] = []
  const fail: Fail = {}
  const documents: Row[] = []
  const events: Row[] = []
  const writes: Array<{ table: string; op: string; payload: unknown }> = []
  const world = {
    log,
    objects,
    removed,
    fail,
    documents,
    events,
    writes,
    parties: [] as Row[],
    fields: [] as Row[],
    rpcArgs: null as Record<string, unknown> | null,
    dbNowMs: null as number | null,
    dbDate: null as string | null,
    previous: null as { id: string; version: number } | null,
    replaced: [] as Array<{ id: string }>,
    saved: { user_id: USER.userId, image_path: SAVED_PATH, image_sha256: sha(IMAGE), updated_at: UPDATED } as Row | null,
    draft: null as Row | null,
  }
  world.draft = signedOffDraft()

  function handle(call: { table: string; op: string; payload?: unknown; filters: Array<[string, string, unknown]> }): { data: unknown; error: unknown } {
    const { table, op, payload, filters } = call
    const has = (col: string): unknown => filters.find((entry) => entry[1] === col)?.[2]
    if (op === 'insert' || op === 'update' || op === 'delete') writes.push({ table, op, payload })
    const boom = { message: 'boom', code: 'XX000', details: null, hint: null }

    if (table === 'signing_upload_drafts') {
      if (op === 'select') return { data: world.draft, error: null }
      if (op === 'update') {
        log.push('link')
        if (fail.link) return { data: null, error: boom }
        const draft = world.draft as Row
        if (fail.linkLostTo) {
          if (typeof fail.linkLostTo === 'string') draft.sent_document_id = fail.linkLostTo
          return { data: [], error: null }
        }
        if (draft.sent_document_id || has('updated_at') !== draft.updated_at) return { data: [], error: null }
        draft.sent_document_id = (payload as Row).sent_document_id
        return { data: [{ id: draft.id }], error: null }
      }
    }
    if (table === 'signing_user_signatures') return { data: world.saved, error: null }
    if (table === 'signing_documents') {
      if (op === 'select') {
        log.push('select:latest')
        return fail.latest ? { data: null, error: boom } : { data: world.previous, error: null }
      }
      if (op === 'insert') {
        log.push('insert:document')
        if (fail.documentInsert) return { data: null, error: fail.documentInsert === 'clash' ? { ...boom, code: '23505' } : boom }
        const row = { ...(payload as Row) }
        documents.push(row)
        return { data: row, error: null }
      }
      if (op === 'update') {
        const update = payload as Row
        if (has('id')) {
          log.push(`void:${String(update.void_reason)}`)
          if (fail.void) return { data: null, error: boom }
          const doc = documents.find((d) => d.id === has('id'))
          if (doc) Object.assign(doc, update)
          return { data: null, error: null }
        }
        log.push('void-earlier')
        return fail.voidEarlier ? { data: null, error: boom } : { data: world.replaced, error: null }
      }
    }
    if (table === 'signing_parties' && op === 'insert') {
      log.push('insert:parties')
      if (fail.partiesInsert) return { data: null, error: boom }
      const partiesRefused = bulkInsertError('signing_parties', payload as Row[])
      if (partiesRefused) return { data: null, error: partiesRefused }
      world.parties = (payload as Row[]).map((row) => ({ email: null, ...row }))
      return { data: world.parties, error: null }
    }
    if (table === 'signing_fields') {
      if (op === 'insert') {
        log.push('insert:fields')
        if (fail.fieldsInsert) return { data: null, error: boom }
        // Like the table: rows stay for good (fields can never be deleted) and the id is the primary key.
        const incoming = payload as Row[]
        const fieldsRefused = bulkInsertError('signing_fields', incoming)
        if (fieldsRefused) return { data: null, error: fieldsRefused }
        const taken = new Set(world.fields.map((row) => row.id))
        if (incoming.some((row) => taken.has(row.id))) {
          return { data: null, error: { message: 'duplicate key value violates unique constraint "signing_fields_pkey"', code: '23505' } }
        }
        world.fields = [...world.fields, ...incoming]
        return { data: (payload as Row[]).map((row) => ({ id: row.id })), error: null }
      }
      log.push('select:dates')
      if (fail.dateRead) return { data: null, error: boom }
      const ownerParty = has('party_id')
      const dates = world.fields.filter((row) => row.party_id === ownerParty && row.type === 'date_signed')
      return { data: dates.map((row) => ({ id: row.id, value: world.dbDate })), error: null }
    }
    if (table === 'signing_events') {
      const event = (payload as Row).event as string
      log.push(`event:${event}`)
      if (fail.eventInsert === event) return { data: null, error: boom }
      events.push(payload as Row)
      return { data: null, error: null }
    }
    throw new Error(`Unscripted call ${table}.${op}`)
  }

  function builder(table: string) {
    const call = { table, op: 'select', payload: undefined as unknown, filters: [] as Array<[string, string, unknown]> }
    const chain: unknown = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'then') {
            return (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
              try {
                resolve(handle(call))
              } catch (error) {
                reject(error)
              }
            }
          }
          return (...args: unknown[]) => {
            if (prop === 'insert' || prop === 'update' || prop === 'delete') {
              call.op = prop
              call.payload = args[0]
            } else if (['eq', 'is', 'neq', 'lt', 'in'].includes(prop)) {
              call.filters.push([prop, args[0] as string, args[1]])
            }
            return chain
          }
        },
      }
    )
    return chain
  }

  const bucket = {
    upload: vi.fn(async (path: string, body: Buffer) => {
      const name = path.endsWith('document.pdf') ? 'document' : 'image'
      log.push(`upload:${name}`)
      if (fail.upload === name) return { data: null, error: { message: 'boom', statusCode: '500' } }
      objects.set(path, Buffer.from(body))
      return { data: { path }, error: null }
    }),
    download: vi.fn(async (path: string) => {
      const found = objects.get(path)
      if (!found) return { data: null, error: { message: 'Object not found', statusCode: '404' } }
      return { data: new Blob([new Uint8Array(found)]), error: null }
    }),
    remove: vi.fn(async (paths: string[]) => {
      removed.push(paths)
      for (const path of paths) objects.delete(path)
      return { data: [], error: null }
    }),
  }

  const client = {
    from: builder,
    storage: { from: () => bucket },
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      log.push('rpc')
      world.rpcArgs = args
      expect(name).toBe('signing_record_upload_signature')
      if (fail.rpcError) return { data: null, error: { message: 'boom', code: 'XX000' } }
      if (fail.rpcRefused) return { data: { ok: false, reason: 'required_fields_missing' }, error: null }
      // What the database does: fills date fields with the London date at ITS clock.
      world.dbDate = formatUploadSignedDate(new Date(world.dbNowMs ?? Date.now()))
      return { data: { ok: true, completed: false, document_status: 'part_signed' }, error: null }
    }),
  }
  return Object.assign(world, { client })
}

function signedOffDraft(overrides: Row = {}): Row {
  const fields = baseFields()
  return {
    id: DRAFT_ID,
    series_id: DRAFT_ID,
    title: 'Retainer',
    brand: 'staff',
    message: 'Please sign this week.',
    vendor_id: null,
    original_pdf_path: ORIGINAL_PATH,
    original_sha256: sha(ORIGINAL),
    page_count: 1,
    pages: [{ page: 1, cropBox: { x: 0, y: 0, width: 612, height: 792 }, rotation: 0, width: 612, height: 792 }],
    recipients: [
      { key: KEY, name: 'Sam Signer', email: 'sam@example.com', role: 'client', signingForCompany: true, companyName: 'Acme Ltd', order: 1, contactId: null },
    ],
    fields,
    owner_signed_at: '2026-12-04T10:30:00.000Z',
    owner_signature: {
      signedAt: '2026-12-04T10:30:00.000Z',
      typedName: 'Peter Pitcher',
      agreedText: uploadedOwnerAgreementText('Retainer'),
      ip: '203.0.113.9',
      userAgent: 'Safari',
      city: 'Staines',
      region: 'ENG',
      country: 'GB',
      signatureImageSha256: sha(IMAGE),
      originalSha256: sha(ORIGINAL),
      fieldsSha256: fieldsFingerprint(fields as never),
    },
    sent_document_id: null,
    created_by: USER.userId,
    created_at: UPDATED,
    updated_at: UPDATED,
    ...overrides,
  }
}

let world: ReturnType<typeof makeWorld>

const run = () => sendUploadedDocument({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, user: USER, evidence: EVIDENCE })
const stages = (): string[] => world.log.filter((entry) => !entry.startsWith('select:'))

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  world = makeWorld()
  mocks.createAdminClient.mockReturnValue(world.client)
  mocks.build.mockResolvedValue(OWNER_SIGNED_PDF)
  mocks.email.mockResolvedValue({ success: true })
  mocks.alert.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a successful send', () => {
  it('does the steps in the plan order and links the draft before voiding earlier versions and emailing', async () => {
    world.previous = { id: 'prev-doc', version: 2 }
    world.replaced = [{ id: 'prev-doc' }]
    const result = await run()
    expect(result.ok).toBe(true)
    expect(stages()).toEqual([
      'upload:document',
      'upload:image',
      'insert:document',
      'insert:parties',
      'insert:fields',
      'event:created',
      'rpc',
      'link',
      'void-earlier',
      'event:voided',
      'event:sent',
    ])
  })

  it('inserts the owner as the company party before the signers, so the owner signature can never complete the document', async () => {
    await run()
    const parties = world.writes.find((write) => write.table === 'signing_parties')?.payload as Row[]
    expect(parties).toHaveLength(2)
    expect(parties[0]).toMatchObject({ role: 'company', name: 'Peter Pitcher', auth_user_id: USER.userId })
    expect(parties[0]).toMatchObject({ hashed_token: null, identity_check: 'none', email: null })
    expect(parties[1]).toMatchObject({
      role: 'client',
      name: 'Sam Signer',
      email: 'sam@example.com',
      signing_for_company: true,
      company_name: 'Acme Ltd',
      identity_check: 'none',
    })
    expect(String(parties[1].hashed_token)).toMatch(/^[0-9a-f]{64}$/)
    const rpcIndex = world.log.indexOf('rpc')
    expect(world.log.indexOf('insert:parties')).toBeLessThan(rpcIndex)
    expect(world.log.indexOf('insert:fields')).toBeLessThan(rpcIndex)
    expect(world.documents[0].status).toBe('sent')
  })

  it('points each field at a specific party and carries the owner values only', async () => {
    await run()
    const [ownerParty, signerParty] = world.parties
    // Rows are minted fresh at Send, in the draft's order.
    const draftOrder = baseFields().map((field) => field.id)
    const byId = new Map(world.fields.map((row, index) => [draftOrder[index], row]))
    expect(world.fields).toHaveLength(6)
    expect(world.fields.map((row) => row.id)).not.toEqual(expect.arrayContaining([ID(1)]))
    expect(byId.get(ID(1))?.party_id).toBe(ownerParty.id)
    expect(byId.get(ID(4))?.party_id).toBe(signerParty.id)
    expect(byId.get(ID(6))?.party_id).toBe(signerParty.id)
    expect(byId.get(ID(3))).toMatchObject({ value: '12345678', label: 'Company number' })
    expect(byId.get(ID(3))?.filled_at).toBeTruthy()
    expect(byId.get(ID(6))).toMatchObject({ value: null, filled_at: null })
  })

  it('records the owner signature with method sender, his saved image copy and the evidence from his sign-off', async () => {
    await run()
    const ownerPartyId = world.parties[0].id as string
    expect(world.rpcArgs).toMatchObject({
      p_party_id: ownerPartyId,
      p_typed_name: 'Peter Pitcher',
      p_agreed_text: uploadedOwnerAgreementText('Retainer'),
      p_method: 'sender',
      p_signature_style: 'image',
      p_signature_image_path: `signing_upload/${DRAFT_ID}/${world.documents[0].id}/signatures/${ownerPartyId}.png`,
      p_signature_image_sha256: sha(IMAGE),
      p_ip: '203.0.113.9',
      p_user_agent: 'Safari',
      p_city: 'Staines',
      p_country: 'GB',
      p_auth_user_id: USER.userId,
    })
    expect([...world.objects.keys()]).toContain(world.rpcArgs?.p_signature_image_path)
  })

  it('stores the owner-signed PDF and its fingerprint as the source, with the upload facts in the context', async () => {
    const result = await run()
    const doc = world.documents[0]
    expect(doc).toMatchObject({
      kind: 'uploaded_document',
      mode: 'sign',
      brand: 'staff',
      subject_type: 'signing_upload',
      subject_id: DRAFT_ID,
      series_key: 'uploaded_document',
      version: 1,
      supersedes_id: null,
      status: 'sent',
      source_sha256: sha(OWNER_SIGNED_PDF),
      source_pdf_path: `signing_upload/${DRAFT_ID}/${doc.id}/document.pdf`,
      created_by: USER.userId,
    })
    expect(world.objects.get(doc.source_pdf_path as string)?.equals(OWNER_SIGNED_PDF)).toBe(true)
    expect(readUploadedContext(doc.context)).toEqual({
      draft_id: DRAFT_ID,
      message: 'Please sign this week.',
      sender_name: 'Peter Pitcher',
      original_sha256: sha(ORIGINAL),
      uploaded_sha256: sha(RAW),
      page_count: 1,
      owner_party_id: world.parties[0].id,
    })
    expect(result.ok && result.data.documentId).toBe(doc.id)
    const created = world.events.find((event) => event.event === 'created')
    expect(created?.meta).toMatchObject({ version: 1, source_sha256: sha(OWNER_SIGNED_PDF), draft_id: DRAFT_ID, owner_signoff: { ip: '203.0.113.9', city: 'Staines' } })
  })

  it('gives a new version in the series the next number and supersedes_id', async () => {
    world.previous = { id: 'prev-doc', version: 3 }
    await run()
    expect(world.documents[0]).toMatchObject({ version: 4, supersedes_id: 'prev-doc' })
  })

  it('links the draft to the document and emails each signer, reporting each delivery', async () => {
    const result = await run()
    expect((world.draft as Row).sent_document_id).toBe(world.documents[0].id)
    expect(mocks.email).toHaveBeenCalledTimes(1)
    expect(mocks.email.mock.calls[0][0]).toMatchObject({ isReminder: false, party: { name: 'Sam Signer' } })
    expect(result.ok && result.data.deliveries).toEqual([
      { partyId: world.parties[1].id, name: 'Sam Signer', email: 'sam@example.com', email_status: 'sent', error: undefined, code: undefined, uncertain: undefined },
    ])
  })

  it('passes the owner values and the draft file to the PDF builder', async () => {
    await run()
    const input = mocks.build.mock.calls[0][0]
    expect(input.original.equals(ORIGINAL)).toBe(true)
    expect(input.owner).toEqual({ typedName: 'Peter Pitcher' })
    expect(input.signatureImage.equals(IMAGE)).toBe(true)
    expect(input.signedAt).toBeInstanceOf(Date)
  })
})

describe('refusals before anything is written', () => {
  const untouched = (): void => {
    expect(world.writes).toEqual([])
    expect(world.log.filter((entry) => entry.startsWith('upload') || entry === 'rpc')).toEqual([])
    expect(mocks.email).not.toHaveBeenCalled()
  }

  it('refuses a draft with no sign-off', async () => {
    Object.assign(world.draft as Row, { owner_signed_at: null, owner_signature: null })
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'not_signed_off' })
    untouched()
  })

  it('refuses a sign-off made against other fields (cleared by the database, caught here as well)', async () => {
    ;(world.draft as Row).fields = [...baseFields(), f(ID(9), KEY, 'full_name')]
    expect(await run()).toMatchObject({ ok: false, code: 'signoff_stale' })
    untouched()
  })

  it('refuses a sign-off made against an older file', async () => {
    ;(world.draft as Row).original_sha256 = sha('another file')
    expect(await run()).toMatchObject({ ok: false, code: 'signoff_stale' })
    untouched()
  })

  it('refuses a sign-off made with different wording', async () => {
    ;(world.draft as Row).title = 'Renamed'
    expect(await run()).toMatchObject({ ok: false, code: 'signoff_stale' })
    untouched()
  })

  it('refuses when a signer has no signature field', async () => {
    const fields = baseFields().filter((field) => field.id !== ID(4))
    const draft = signedOffDraft({ fields })
    ;(draft.owner_signature as Row).fieldsSha256 = fieldsFingerprint(fields as never)
    world.draft = draft
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'missing_signature_field' })
    expect(!result.ok && result.message).toContain('Sam Signer')
    untouched()
  })

  it('refuses when a required owner text field is empty', async () => {
    const fields = baseFields().map((field) => (field.id === ID(3) ? { ...field, value: null } : field))
    const draft = signedOffDraft({ fields })
    ;(draft.owner_signature as Row).fieldsSha256 = fieldsFingerprint(fields as never)
    world.draft = draft
    expect(await run()).toMatchObject({ ok: false, code: 'invalid_fields' })
    untouched()
  })

  it('refuses a draft that changed since it was loaded (stale)', async () => {
    const result = await sendUploadedDocument({ draftId: DRAFT_ID, expectedUpdatedAt: '2026-12-04T09:00:00+00:00', user: USER, evidence: EVIDENCE })
    expect(result).toMatchObject({ ok: false, code: 'stale' })
    untouched()
  })

  it('refuses a draft already sent', async () => {
    ;(world.draft as Row).sent_document_id = 'some-doc'
    expect(await run()).toMatchObject({ ok: false, code: 'sent' })
    untouched()
  })

  it('refuses when his saved signature was replaced after he signed', async () => {
    world.saved = { ...(world.saved as Row), image_sha256: sha('different image') }
    expect(await run()).toMatchObject({ ok: false, code: 'signoff_stale' })
    untouched()
  })

  it('refuses when his saved signature was removed', async () => {
    world.saved = null
    expect(await run()).toMatchObject({ ok: false, code: 'no_saved_signature' })
    untouched()
  })

  it('refuses a stored original that no longer matches its fingerprint, and raises an alert', async () => {
    world.objects.set(ORIGINAL_PATH, Buffer.from('tampered'))
    const result = await run()
    expect(result.ok).toBe(false)
    expect(mocks.alert).toHaveBeenCalled()
    untouched()
  })

  it('refuses a draft whose file path points at another draft', async () => {
    ;(world.draft as Row).original_pdf_path = `signing_upload/${KEY}/${UPLOAD_ID}/original.pdf`
    expect((await run()).ok).toBe(false)
    expect(mocks.alert).toHaveBeenCalled()
    untouched()
  })

  it('shows a failure and writes nothing when the PDF build fails', async () => {
    mocks.build.mockRejectedValue(new Error('pdf-lib exploded'))
    const result = await run()
    expect(result).toMatchObject({ ok: false })
    expect(!result.ok && result.message).toMatch(/not sent/i)
    expect(mocks.alert).toHaveBeenCalled()
    untouched()
  })

  it('shows a failure when the PDF build returns nothing', async () => {
    mocks.build.mockResolvedValue(Buffer.alloc(0))
    expect((await run()).ok).toBe(false)
    untouched()
  })
})

describe('a failure at each step leaves nothing half live', () => {
  const expectNotLive = (): void => {
    expect((world.draft as Row).sent_document_id).toBeNull()
    expect(mocks.email).not.toHaveBeenCalled()
    expect(mocks.alert).toHaveBeenCalled()
  }
  const expectVoided = (): void => {
    expect(world.documents).toHaveLength(1)
    expect(world.documents[0].status).toBe('voided')
    expect(String(world.documents[0].void_reason)).toMatch(/^Send failed at/)
    expect(world.log.some((entry) => entry.startsWith('void:Send failed at'))).toBe(true)
  }

  it('storing the PDF fails: no document, nothing stored', async () => {
    world.fail.upload = 'document'
    const result = await run()
    expect(result).toMatchObject({ ok: false })
    expect(world.documents).toHaveLength(0)
    expect(world.log).not.toContain('insert:document')
    expectNotLive()
  })

  it('storing the signature image fails: the stored PDF is removed and no document is made', async () => {
    world.fail.upload = 'image'
    expect(await run()).toMatchObject({ ok: false })
    expect(world.documents).toHaveLength(0)
    expect(world.removed.flat().some((path) => path.endsWith('document.pdf'))).toBe(true)
    expect([...world.objects.keys()].some((path) => path.endsWith('document.pdf'))).toBe(false)
    expectNotLive()
  })

  it('reading earlier versions fails: nothing is made and the stored files are removed', async () => {
    world.fail.latest = true
    expect(await run()).toMatchObject({ ok: false })
    expect(world.documents).toHaveLength(0)
    expect(world.removed.flat().length).toBeGreaterThan(0)
    expectNotLive()
  })

  it('inserting the document fails: the stored files are removed', async () => {
    world.fail.documentInsert = true
    const result = await run()
    expect(result).toMatchObject({ ok: false })
    expect(world.documents).toHaveLength(0)
    expect(world.removed.flat().length).toBeGreaterThan(0)
    expect(world.log).not.toContain('insert:parties')
    expectNotLive()
  })

  it('a version clash from a send at the same moment is explained', async () => {
    world.fail.documentInsert = 'clash'
    const result = await run()
    expect(!result.ok && result.message).toMatch(/same moment/)
    expectNotLive()
  })

  it('inserting the parties fails: the document is voided', async () => {
    world.fail.partiesInsert = true
    expect(await run()).toMatchObject({ ok: false })
    expectVoided()
    expect(world.log).not.toContain('insert:fields')
    expectNotLive()
  })

  it('inserting the fields fails: the document is voided and the owner never signs', async () => {
    world.fail.fieldsInsert = true
    expect(await run()).toMatchObject({ ok: false })
    expectVoided()
    expect(world.log).not.toContain('rpc')
    expectNotLive()
  })

  it('the created event fails: the document is voided', async () => {
    world.fail.eventInsert = 'created'
    expect(await run()).toMatchObject({ ok: false })
    expectVoided()
    expect(world.log).not.toContain('rpc')
    expectNotLive()
  })

  it('the owner signature call errors: the document is voided', async () => {
    world.fail.rpcError = true
    const result = await run()
    expect(result).toMatchObject({ ok: false })
    expect(!result.ok && result.message).toMatch(/not sent/i)
    expectVoided()
    expectNotLive()
  })

  it('the owner signature call is refused: the document is voided', async () => {
    world.fail.rpcRefused = true
    expect(await run()).toMatchObject({ ok: false })
    expectVoided()
    expect(world.log).not.toContain('link')
    expectNotLive()
  })

  it('reading the date back fails: the document is voided', async () => {
    world.fail.dateRead = true
    expect(await run()).toMatchObject({ ok: false })
    expectVoided()
    expectNotLive()
  })

  it('linking the draft fails: the document is voided and nobody is emailed', async () => {
    world.fail.link = true
    expect(await run()).toMatchObject({ ok: false })
    expectVoided()
    expect(world.log).not.toContain('void-earlier')
    expectNotLive()
  })

  it('when the withdrawal itself fails the owner is told to withdraw it by hand', async () => {
    world.fail.fieldsInsert = true
    world.fail.void = true
    const result = await run()
    expect(!result.ok && result.message).toMatch(/could not be withdrawn/)
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('never deletes anything: fields and parties are only ever inserted', async () => {
    world.fail.rpcError = true
    await run()
    expect(world.writes.filter((write) => write.op === 'delete')).toEqual([])
  })
})

describe('a second run after a failure, and two sends at once', () => {
  it('after a failure at the fields insert, a retry makes one new live document and the draft links once', async () => {
    world.fail.fieldsInsert = true
    expect((await run()).ok).toBe(false)
    expect(world.documents[0].status).toBe('voided')
    const firstId = world.documents[0].id

    world.fail.fieldsInsert = false
    world.previous = { id: firstId as string, version: 1 }
    const second = await run()
    expect(second.ok).toBe(true)
    const live = world.documents.filter((doc) => doc.status === 'sent')
    expect(live).toHaveLength(1)
    expect(live[0].id).not.toBe(firstId)
    expect(live[0]).toMatchObject({ version: 2, supersedes_id: firstId })
    expect((world.draft as Row).sent_document_id).toBe(live[0].id)
  })

  it('after a failure at the owner signature, a retry succeeds and only one document is live', async () => {
    world.fail.rpcError = true
    await run()
    world.fail.rpcError = false
    expect((await run()).ok).toBe(true)
    expect(world.documents.filter((doc) => doc.status === 'sent')).toHaveLength(1)
    expect(mocks.email).toHaveBeenCalledTimes(1)
  })

  it('a retry after the fields were placed and the owner signature failed mints new field ids, so the primary key accepts it', async () => {
    world.fail.rpcError = true
    await run()
    const firstIds = world.fields.map((row) => row.id)
    expect(firstIds).toHaveLength(6)
    world.fail.rpcError = false
    expect((await run()).ok).toBe(true)
    expect(world.fields).toHaveLength(12)
    expect(new Set(world.fields.map((row) => row.id)).size).toBe(12)
    expect(world.fields.slice(6).some((row) => firstIds.includes(row.id))).toBe(false)
  })

  it('a second send after success is refused as sent and creates nothing', async () => {
    expect((await run()).ok).toBe(true)
    const documents = world.documents.length
    ;(world.draft as Row).updated_at = UPDATED
    const again = await run()
    expect(again).toMatchObject({ ok: false, code: 'sent' })
    expect(world.documents).toHaveLength(documents)
    expect(mocks.email).toHaveBeenCalledTimes(1)
  })

  it('two sends at once: the one that loses the draft link voids its own document, says sent, and emails nobody', async () => {
    world.fail.linkLostTo = '99999999-9999-4999-8999-999999999999'
    world.replaced = [{ id: 'would-be-winner' }]
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'sent' })
    expect(world.documents[0].status).toBe('voided')
    // The winner's live document is never touched by the loser.
    expect(world.log).not.toContain('void-earlier')
    expect(mocks.email).not.toHaveBeenCalled()
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('a draft edited after it was read loses the link and is refused as stale', async () => {
    world.fail.linkLostTo = true
    expect(await run()).toMatchObject({ ok: false, code: 'stale' })
    expect(world.documents[0].status).toBe('voided')
    expect(mocks.email).not.toHaveBeenCalled()
  })
})

describe('emails', () => {
  it('a failed email is reported in deliveries and raised, and does not void the document', async () => {
    mocks.email.mockResolvedValue({ success: false, error: 'Mailbox full', code: 'recipient_suppressed', uncertain: false })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.ok && result.data.deliveries[0]).toMatchObject({ email_status: 'failed', error: 'Mailbox full', code: 'recipient_suppressed' })
    expect(world.documents[0].status).toBe('sent')
    expect((world.draft as Row).sent_document_id).toBe(world.documents[0].id)
    expect(mocks.alert).toHaveBeenCalled()
    expect(world.log).not.toContain('event:sent')
  })

  it('an email builder that throws is a failed delivery, not a crash', async () => {
    mocks.email.mockRejectedValue(new Error('not built'))
    const result = await run()
    expect(result.ok && result.data.deliveries[0]).toMatchObject({ email_status: 'failed', error: 'not built' })
    expect(world.documents[0].status).toBe('sent')
  })

  it('a failure to record the sent event does not undo anything and is raised', async () => {
    world.fail.eventInsert = 'sent'
    const result = await run()
    expect(result.ok).toBe(true)
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('sends one email per signer', async () => {
    const draft = signedOffDraft()
    const second = '55555555-5555-4555-8555-555555555555'
    const fields = [...baseFields(), f(ID(7), second, 'signature', { required: true })]
    draft.fields = fields
    draft.recipients = [
      ...(draft.recipients as Row[]),
      { key: second, name: 'Dee Signer', email: 'dee@example.com', role: 'supplier', signingForCompany: false, companyName: 'Ignored Ltd', order: 2, contactId: null },
    ]
    ;(draft.owner_signature as Row).fieldsSha256 = fieldsFingerprint(fields as never)
    world.draft = draft
    await run()
    expect(mocks.email).toHaveBeenCalledTimes(2)
    const parties = world.writes.find((write) => write.table === 'signing_parties')?.payload as Row[]
    expect(parties[2]).toMatchObject({ role: 'supplier', signing_for_company: false, company_name: null })
  })
})

describe('earlier versions', () => {
  it('a failure to void earlier versions is raised but does not undo the send', async () => {
    world.previous = { id: 'prev-doc', version: 1 }
    world.fail.voidEarlier = true
    const result = await run()
    expect(result.ok).toBe(true)
    expect(world.documents[0].status).toBe('sent')
    expect(mocks.alert).toHaveBeenCalled()
    expect(mocks.email).toHaveBeenCalledTimes(1)
  })
})

/**
 * The date stamped into the PDF is formatted from the instant Send builds it; the database fills
 * the same field from its own clock a moment later. The two agree except across London midnight,
 * where Send voids and refuses. Each case sets Send's clock and the database's clock, and runs
 * identically under UTC and Europe/London because the date comes from an explicit time zone.
 */
describe('the date signed across London midnight', () => {
  const at = (iso: string): number => new Date(iso).getTime()

  async function sendWith(sendAtIso: string, dbAtIso: string) {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at(sendAtIso))
    world.dbNowMs = at(dbAtIso)
    return run()
  }
  const stampedDateArg = (): string => formatUploadSignedDate(mocks.build.mock.calls[0][0].signedAt as Date)

  it('summer, both clocks before midnight: sends with 01 Jul 2026', async () => {
    const result = await sendWith('2026-07-01T22:59:58.000Z', '2026-07-01T22:59:59.000Z')
    expect(result.ok).toBe(true)
    expect(stampedDateArg()).toBe('01 Jul 2026')
    expect(world.dbDate).toBe('01 Jul 2026')
  })

  it('summer, both clocks after midnight: sends with 02 Jul 2026', async () => {
    const result = await sendWith('2026-07-01T23:00:01.000Z', '2026-07-01T23:00:02.000Z')
    expect(result.ok).toBe(true)
    expect(stampedDateArg()).toBe('02 Jul 2026')
    expect(world.dbDate).toBe('02 Jul 2026')
  })

  it('summer, stamped before midnight and signed after: voided and refused, nothing emailed', async () => {
    const result = await sendWith('2026-07-01T22:59:59.500Z', '2026-07-01T23:00:00.500Z')
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toMatch(/midnight/)
    expect(stampedDateArg()).toBe('01 Jul 2026')
    expect(world.dbDate).toBe('02 Jul 2026')
    expect(world.documents[0].status).toBe('voided')
    expect((world.draft as Row).sent_document_id).toBeNull()
    expect(mocks.email).not.toHaveBeenCalled()
  })

  it('winter (GMT), the UTC and London dates agree: stamped before and signed after midnight is refused', async () => {
    const result = await sendWith('2026-12-31T23:59:59.500Z', '2027-01-01T00:00:00.500Z')
    expect(result.ok).toBe(false)
    expect(stampedDateArg()).toBe('31 Dec 2026')
    expect(world.dbDate).toBe('01 Jan 2027')
  })

  it('winter, after midnight on both sides: sends with 01 Jan 2027', async () => {
    const result = await sendWith('2027-01-01T00:00:01.000Z', '2027-01-01T00:00:02.000Z')
    expect(result.ok).toBe(true)
    expect(stampedDateArg()).toBe('01 Jan 2027')
  })

  it('a late-evening UTC time in summer is already the next London day on both sides', async () => {
    const result = await sendWith('2026-09-30T23:30:00.000Z', '2026-09-30T23:30:01.000Z')
    expect(result.ok).toBe(true)
    expect(stampedDateArg()).toBe('01 Oct 2026')
    expect(world.dbDate).toBe('01 Oct 2026')
  })
})
