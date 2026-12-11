// @vitest-environment node
// issueStaffHandbook, the one build-and-send behind the button, the new starter hook and the
// January job: no sender needed, a waiting one always stops it, onlyIfNone also stops on one made
// this London year.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({ client: null as unknown, prepare: vi.fn(), create: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/prepare', () => ({ prepareSigningDocument: mocks.prepare }))
vi.mock('@/lib/signing/service', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/signing/service')>()), createSigningRequest: mocks.create }))

import { issueStaffHandbook } from '@/lib/signing/staff-handbook'

const ID = '11111111-1111-4111-8111-111111111111'
const EMPLOYEE = { employee_id: ID, first_name: 'sam', last_name: "o'brien", email_address: 'sam@example.com', date_of_birth: '1990-01-01' }
const NOW = new Date('2027-01-01T09:00:00Z')

function seed(documents: Array<Record<string, unknown>>): void {
  mocks.client = createFakeDb({
    signing_documents: documents.map((document, index) => ({ id: `d${index}`, subject_type: 'employee', subject_id: ID, kind: 'staff_handbook', ...document })),
  }).client
}

beforeEach(() => {
  vi.clearAllMocks()
  seed([])
  mocks.prepare.mockResolvedValue({ pdf: Buffer.from('%PDF'), render: { html: '', profile: 'a4_css_page', slots: {}, hasInitials: false } })
  mocks.create.mockResolvedValue({ documentId: 'new', version: 1, deliveries: [] })
})

describe('issueStaffHandbook', () => {
  it('builds the acknowledge-mode document for the worker alone and sends it with no sender', async () => {
    const outcome = await issueStaffHandbook({ employee: EMPLOYEE, sender: null, now: NOW })
    expect(outcome.status).toBe('sent')
    expect(mocks.prepare.mock.calls[0][0]).toMatchObject({ mode: 'acknowledge', sender: null, parties: [{ role: 'worker' }] })
    const html = mocks.prepare.mock.calls[0][0].source.html as string
    expect(html).toContain('Staff handbook and privacy notice')
    expect(mocks.create.mock.calls[0][0]).toMatchObject({
      kind: 'staff_handbook',
      title: 'Staff handbook and privacy notice',
      createdBy: null,
      parties: [{ role: 'worker', email: 'sam@example.com', identityCheck: 'date_of_birth' }],
    })
  })

  it('always stops for one waiting to be confirmed', async () => {
    seed([{ status: 'part_signed', created_at: '2026-06-01T00:00:00Z' }])
    expect(await issueStaffHandbook({ employee: EMPLOYEE, sender: null, now: NOW })).toEqual({ status: 'skipped', reason: 'open' })
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('lets a manager send again after last year\'s was confirmed, but onlyIfNone does not send a second this year', async () => {
    seed([{ status: 'completed', created_at: '2026-01-01T09:00:00Z' }])
    expect((await issueStaffHandbook({ employee: EMPLOYEE, sender: null, now: NOW })).status).toBe('sent')
    seed([{ status: 'completed', created_at: '2027-01-01T08:00:00Z' }])
    expect(await issueStaffHandbook({ employee: EMPLOYEE, sender: null, onlyIfNone: true, now: NOW })).toEqual({ status: 'skipped', reason: 'already_this_year' })
  })

  it('does not count a voided one this year', async () => {
    seed([{ status: 'voided', created_at: '2027-01-01T08:00:00Z' }])
    expect((await issueStaffHandbook({ employee: EMPLOYEE, sender: null, onlyIfNone: true, now: NOW })).status).toBe('sent')
  })

  it('for the January job, an open one from an earlier year does not stop this year\'s, but one from this year does', async () => {
    seed([{ status: 'sent', created_at: '2026-12-05T10:00:00Z' }])
    const replaced = await issueStaffHandbook({ employee: EMPLOYEE, sender: null, onlyIfNone: true, replaceEarlierOpen: true, now: NOW })
    expect(replaced.status).toBe('sent')
    seed([{ status: 'sent', created_at: '2027-01-01T08:00:00Z' }])
    expect(await issueStaffHandbook({ employee: EMPLOYEE, sender: null, onlyIfNone: true, replaceEarlierOpen: true, now: NOW })).toEqual({
      status: 'skipped',
      reason: 'already_this_year',
    })
  })

  it('the new starter hook (onlyIfNone alone) still stops for any open one, whatever its year', async () => {
    seed([{ status: 'sent', created_at: '2026-12-05T10:00:00Z' }])
    expect(await issueStaffHandbook({ employee: EMPLOYEE, sender: null, onlyIfNone: true, now: NOW })).toEqual({ status: 'skipped', reason: 'open' })
  })

  it('fails closed when it cannot tell whether one is out', async () => {
    mocks.client = { from: () => { throw new Error('db down') } }
    await expect(issueStaffHandbook({ employee: EMPLOYEE, sender: null, now: NOW })).rejects.toThrow()
    expect(mocks.create).not.toHaveBeenCalled()
  })
})
