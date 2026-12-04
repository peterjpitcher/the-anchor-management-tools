import { vi } from 'vitest'

type Result = { data?: unknown; error?: unknown }

/**
 * A scripted stand-in for the admin Supabase client. Table reads and writes take the next queued
 * result for that table (default: no data, no error); every call is recorded for assertions.
 * Storage is a map of path to bytes with switches to make an operation fail.
 */
export function makeFakeAdmin() {
  const queues = new Map<string, Result[]>()
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const objects = new Map<string, Buffer>()
  const storageFail = { upload: false, download: false, info: false, remove: false, signedUpload: false }
  const removed: string[][] = []
  /** What storage metadata reports for a path, when it should differ from the bytes held (a very large file). */
  const sizeOverrides = new Map<string, number>()

  function queue(table: string, ...results: Result[]): void {
    queues.set(table, [...(queues.get(table) ?? []), ...results])
  }

  function from(table: string) {
    const chain: unknown = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'then') {
            const next = queues.get(table)?.shift() ?? { data: null, error: null }
            return (resolve: (value: Result) => void) => resolve({ data: null, error: null, ...next })
          }
          return (...args: unknown[]) => {
            calls.push({ table, method: prop, args })
            return chain
          }
        },
      }
    )
    return chain
  }

  const bucket = {
    upload: vi.fn(async (path: string, body: Buffer) => {
      if (storageFail.upload) return { data: null, error: { message: 'boom', statusCode: '500' } }
      if (objects.has(path)) return { data: null, error: { message: 'The resource already exists', statusCode: '409' } }
      objects.set(path, Buffer.from(body))
      return { data: { path }, error: null }
    }),
    download: vi.fn(async (path: string) => {
      if (storageFail.download) return { data: null, error: { message: 'boom', statusCode: '500' } }
      const found = objects.get(path)
      if (!found) return { data: null, error: { message: 'Object not found', statusCode: '404' } }
      return { data: new Blob([new Uint8Array(found)]), error: null }
    }),
    info: vi.fn(async (path: string) => {
      if (storageFail.info) return { data: null, error: { message: 'boom', statusCode: '500' } }
      const found = objects.get(path)
      if (!found) return { data: null, error: { message: 'Object not found', statusCode: '404' } }
      return { data: { id: path, name: path, size: sizeOverrides.get(path) ?? found.length }, error: null }
    }),
    remove: vi.fn(async (paths: string[]) => {
      removed.push(paths)
      if (storageFail.remove) return { data: null, error: { message: 'boom' } }
      for (const path of paths) objects.delete(path)
      return { data: [], error: null }
    }),
    createSignedUploadUrl: vi.fn(async (path: string) =>
      storageFail.signedUpload ? { data: null, error: { message: 'boom' } } : { data: { path, token: 'tok' }, error: null }
    ),
    createSignedUrl: vi.fn(async (path: string) => ({ data: { signedUrl: `https://signed.example/${path}` }, error: null })),
    list: vi.fn(async () => ({ data: [], error: null })),
    copy: vi.fn(async () => ({ data: null, error: null })),
  }

  return {
    client: { from, storage: { from: () => bucket } },
    queue,
    calls,
    objects,
    sizeOverrides,
    storageFail,
    removed,
    bucket,
  }
}

export const ADMIN = { userId: '11111111-1111-4111-8111-111111111111', email: 'owner@example.com' }
export const DRAFT_ID = '22222222-2222-4222-8222-222222222222'
export const UPLOAD_ID = '33333333-3333-4333-8333-333333333333'
export const UPDATED = '2026-12-04T10:00:00.123456+00:00'

export function draftRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: DRAFT_ID,
    series_id: DRAFT_ID,
    title: 'Retainer',
    brand: 'staff',
    message: null,
    vendor_id: null,
    original_pdf_path: null,
    original_sha256: null,
    page_count: null,
    pages: [],
    recipients: [],
    fields: [],
    owner_signed_at: null,
    owner_signature: null,
    sent_document_id: null,
    created_by: ADMIN.userId,
    created_at: UPDATED,
    updated_at: UPDATED,
    ...overrides,
  }
}
