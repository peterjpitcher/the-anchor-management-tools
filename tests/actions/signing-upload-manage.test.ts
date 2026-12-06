// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  logAuditEvent: vi.fn(),
  revalidatePath: vi.fn(),
  readUploadedRecord: vi.fn(),
  withdrawDocument: vi.fn(),
  startVersion: vi.fn(),
  sendSigningReminder: vi.fn(),
}))

vi.mock('@/lib/signing/uploads/access', () => ({ requireSigningUploadsAdmin: mocks.requireAdmin }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.logAuditEvent }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/app/actions/signing', () => ({ sendSigningReminder: mocks.sendSigningReminder }))
vi.mock('@/lib/signing/uploads/manage', () => ({
  readUploadedRecord: mocks.readUploadedRecord,
  withdrawDocument: mocks.withdrawDocument,
  startVersion: mocks.startVersion,
}))

import {
  getUploadedDocumentRecord,
  sendUploadedReminder,
  startNewVersion,
  withdrawUploadedDocument,
} from '@/app/actions/signing-upload-manage'

const ID = '11111111-1111-4111-8111-111111111111'
const ADMIN = { userId: 'user-1', email: 'peter@example.com' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAdmin.mockResolvedValue(ADMIN)
})

describe('access', () => {
  const everyAction: Array<[string, () => Promise<{ success?: boolean; code?: string; error?: string }>]> = [
    ['getUploadedDocumentRecord', () => getUploadedDocumentRecord(ID)],
    ['withdrawUploadedDocument', () => withdrawUploadedDocument({ documentId: ID, reason: 'x' })],
    ['startNewVersion', () => startNewVersion({ documentId: ID })],
    ['sendUploadedReminder', () => sendUploadedReminder(ID)],
  ]

  it.each(everyAction)('%s refuses anyone who is not a super admin and does nothing', async (_name, call) => {
    mocks.requireAdmin.mockRejectedValue(new Error('Insufficient permissions'))
    const result = await call()
    expect(result).toMatchObject({ success: false, error: 'Insufficient permissions', code: 'forbidden' })
    expect(mocks.readUploadedRecord).not.toHaveBeenCalled()
    expect(mocks.withdrawDocument).not.toHaveBeenCalled()
    expect(mocks.startVersion).not.toHaveBeenCalled()
    expect(mocks.sendSigningReminder).not.toHaveBeenCalled()
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('says Unauthorized to someone who is not signed in', async () => {
    mocks.requireAdmin.mockRejectedValue(new Error('Unauthorized'))
    expect(await getUploadedDocumentRecord(ID)).toMatchObject({ error: 'Unauthorized' })
  })
})

describe('withdrawUploadedDocument', () => {
  it('withdraws, audits and returns who could not be told', async () => {
    mocks.withdrawDocument.mockResolvedValue({ ok: true, data: { failedNotices: ['Kim'] } })
    const result = await withdrawUploadedDocument({ documentId: ID, reason: 'Wrong fee' })
    expect(result).toEqual({ success: true, data: { failedNotices: ['Kim'] } })
    expect(mocks.withdrawDocument).toHaveBeenCalledWith({ documentId: ID, reason: 'Wrong fee', userId: 'user-1' })
    expect(mocks.logAuditEvent).toHaveBeenCalledTimes(1)
  })

  it('returns the refusal and writes no audit entry', async () => {
    mocks.withdrawDocument.mockResolvedValue({ ok: false, message: 'Say why you are withdrawing this document.' })
    const result = await withdrawUploadedDocument({ documentId: ID, reason: '' })
    expect(result).toMatchObject({ success: false, error: 'Say why you are withdrawing this document.' })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses an id that is not a document id', async () => {
    const result = await withdrawUploadedDocument({ documentId: 'nope', reason: 'x' })
    expect(result.success).toBe(false)
    expect(mocks.withdrawDocument).not.toHaveBeenCalled()
  })
})

describe('startNewVersion and the record', () => {
  it('starts a version and returns the draft to open', async () => {
    mocks.startVersion.mockResolvedValue({ ok: true, data: { draftId: 'd2' } })
    expect(await startNewVersion({ documentId: ID })).toEqual({ success: true, data: { draftId: 'd2' } })
  })

  it('passes a not-found code through for a draft that was never sent', async () => {
    mocks.readUploadedRecord.mockResolvedValue({ ok: false, code: 'not_found', message: 'This document has not been sent yet.' })
    expect(await getUploadedDocumentRecord(ID)).toMatchObject({ success: false, code: 'not_found' })
  })
})

describe('sendUploadedReminder', () => {
  it('returns the existing reminder\'s refusal as it is', async () => {
    mocks.sendSigningReminder.mockResolvedValue({ error: 'This person has already responded.' })
    expect(await sendUploadedReminder(ID)).toMatchObject({ success: false, error: 'This person has already responded.' })
  })

  it('sends a reminder for a valid party', async () => {
    mocks.sendSigningReminder.mockResolvedValue({ success: true })
    expect(await sendUploadedReminder(ID)).toEqual({ success: true })
    expect(mocks.sendSigningReminder).toHaveBeenCalledWith(ID)
  })
})
