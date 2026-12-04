// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { ADMIN, makeFakeAdmin } from '../lib/signing/uploads/fake-admin'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  createAdminClient: vi.fn(),
  logAuditEvent: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/signing/uploads/access', () => ({ requireSigningUploadsAdmin: mocks.requireAdmin }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.logAuditEvent }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

import { getMySavedSignature, removeMySignatureImage, saveMySignatureImage } from '@/app/actions/signing-upload-signature'

const TABLE = 'signing_user_signatures'
const OLD_SHA = 'a'.repeat(64)
const OLD_PATH = `signing_upload/user-signatures/${ADMIN.userId}/${OLD_SHA}.png`
const OLD_ROW = { user_id: ADMIN.userId, image_path: OLD_PATH, image_sha256: OLD_SHA, updated_at: '2026-12-01T10:00:00.000000+00:00' }

let fake: ReturnType<typeof makeFakeAdmin>

async function form(bytes: Buffer, name = 'sig.png'): Promise<FormData> {
  const data = new FormData()
  data.set('file', new File([new Uint8Array(bytes)], name, { type: 'image/png' }))
  return data
}
const png = (): Promise<Buffer> => sharp({ create: { width: 400, height: 120, channels: 3, background: '#123456' } }).png().toBuffer()

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  fake = makeFakeAdmin()
  mocks.createAdminClient.mockReturnValue(fake.client)
  mocks.requireAdmin.mockResolvedValue(ADMIN)
})

describe('access', () => {
  it('refuses a non-super-admin and nobody signed in on every action', async () => {
    for (const message of ['Insufficient permissions', 'Unauthorized']) {
      mocks.requireAdmin.mockRejectedValue(new Error(message))
      for (const result of [await getMySavedSignature(), await saveMySignatureImage(await form(await png())), await removeMySignatureImage()]) {
        expect(result).toMatchObject({ success: false, error: message, code: 'forbidden' })
      }
    }
    expect(mocks.createAdminClient).not.toHaveBeenCalled()
  })
})

describe('getMySavedSignature', () => {
  it('says there is none, or returns a preview link', async () => {
    fake.queue(TABLE, { data: null })
    expect(await getMySavedSignature()).toEqual({ success: true, data: { hasSignature: false, updatedAt: null, previewUrl: null } })
    fake.queue(TABLE, { data: OLD_ROW })
    const saved = await getMySavedSignature()
    expect(saved.data).toMatchObject({ hasSignature: true, updatedAt: OLD_ROW.updated_at })
    expect(saved.data?.previewUrl).toContain(OLD_PATH)
  })

  it('reports a failed read instead of saying there is none', async () => {
    fake.queue(TABLE, { error: { message: 'down' } })
    expect(await getMySavedSignature()).toMatchObject({ success: false })
  })
})

describe('saveMySignatureImage', () => {
  it('refuses a non-image and an over-size file', async () => {
    expect(await saveMySignatureImage(await form(Buffer.from('text')))).toMatchObject({ success: false, code: 'image_invalid' })
    expect(await saveMySignatureImage(await form(Buffer.alloc(2 * 1024 * 1024 + 1)))).toMatchObject({ success: false, code: 'image_too_large' })
    expect(await saveMySignatureImage(new FormData())).toMatchObject({ success: false, code: 'image_invalid' })
  })

  it('replaces a signature: new path, row moved, old object removed', async () => {
    fake.objects.set(OLD_PATH, Buffer.from('old'))
    fake.queue(TABLE, { data: OLD_ROW }, { data: null })
    const result = await saveMySignatureImage(await form(await png()))
    expect(result.success).toBe(true)
    const upsert = fake.calls.find((c) => c.method === 'upsert')?.args[0] as { image_path: string }
    expect(upsert.image_path).not.toBe(OLD_PATH)
    expect(fake.objects.has(upsert.image_path)).toBe(true)
    expect(fake.objects.has(OLD_PATH)).toBe(false)
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resource_type: 'signing_user_signature' }))
  })

  it('leaves the row untouched when the upload fails', async () => {
    fake.queue(TABLE, { data: OLD_ROW })
    fake.storageFail.upload = true
    const result = await saveMySignatureImage(await form(await png()))
    expect(result.success).toBe(false)
    expect(fake.calls.some((c) => c.method === 'upsert')).toBe(false)
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('keeps the old object and drops the new one when the row write fails', async () => {
    fake.objects.set(OLD_PATH, Buffer.from('old'))
    fake.queue(TABLE, { data: OLD_ROW }, { error: { message: 'down', code: '08006' } })
    const result = await saveMySignatureImage(await form(await png()))
    expect(result.success).toBe(false)
    expect(fake.objects.has(OLD_PATH)).toBe(true)
    expect([...fake.objects.keys()]).toEqual([OLD_PATH])
  })
})

describe('saveMySignatureImage overlapping saves', () => {
  it('keeps the new image when a second save of the same image got its row in first', async () => {
    // Learn the image's path from a plain attempt, then replay it with the rival row in place.
    fake.queue(TABLE, { data: OLD_ROW }, { data: null })
    await saveMySignatureImage(await form(await png()))
    const path = (fake.calls.find((c) => c.method === 'upsert')?.args[0] as { image_path: string }).image_path

    fake = makeFakeAdmin()
    mocks.createAdminClient.mockReturnValue(fake.client)
    fake.objects.set(OLD_PATH, Buffer.from('old'))
    const rival = { ...OLD_ROW, image_path: path, updated_at: '2026-12-04T10:00:00.000000+00:00' }
    fake.queue(TABLE, { data: OLD_ROW }, { error: { message: 'conflict', code: '40001' } }, { data: rival })
    const result = await saveMySignatureImage(await form(await png()))
    expect(result.success).toBe(true)
    expect(fake.objects.has(path)).toBe(true)
  })

  it('does not remove the previous object when a concurrent save has put it back in use', async () => {
    fake.objects.set(OLD_PATH, Buffer.from('old'))
    fake.queue(TABLE, { data: OLD_ROW }, { data: null }, { data: OLD_ROW })
    expect((await saveMySignatureImage(await form(await png()))).success).toBe(true)
    expect(fake.objects.has(OLD_PATH)).toBe(true)
  })
})

describe('removeMySignatureImage', () => {
  it('removes the row then the object', async () => {
    fake.objects.set(OLD_PATH, Buffer.from('old'))
    fake.queue(TABLE, { data: OLD_ROW }, { data: null })
    expect(await removeMySignatureImage()).toEqual({ success: true })
    expect(fake.objects.has(OLD_PATH)).toBe(false)
  })

  it('does not claim success, or touch the object, when the row delete fails', async () => {
    fake.objects.set(OLD_PATH, Buffer.from('old'))
    fake.queue(TABLE, { data: OLD_ROW }, { error: { message: 'down' } })
    expect(await removeMySignatureImage()).toMatchObject({ success: false })
    expect(fake.objects.has(OLD_PATH)).toBe(true)
  })
})
