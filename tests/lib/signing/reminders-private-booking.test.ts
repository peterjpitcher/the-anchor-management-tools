// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

/**
 * The daily signing reminders for private booking documents (owner decision, 5 December 2026):
 * - a contract is not chased once it no longer needs a signature;
 * - a customer gets at most one automatic reminder a day, and a deposit or balance reminder wins.
 * The subject state and the day guard are the real ones here; only the send and the e-mail are mocked.
 */

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  resend: vi.fn(),
  sendEmail: vi.fn(),
  alert: vi.fn(),
}))

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: mocks.sendEmail }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/signing/subjects', () => ({ describeSigningSubject: async () => ({ label: 'Alex Guest', path: '/private-bookings/pb-1' }) }))
vi.mock('@/lib/signing/service', () => ({ resendSigningLink: mocks.resend, finaliseSigningDocument: vi.fn() }))

import { runSigningReminders } from '@/lib/signing/reminders'

const NOW = new Date('2026-10-20T09:30:00.000Z')
const DAY = 24 * 60 * 60 * 1000
const daysAgo = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString()
const inDays = (days: number): string => new Date(NOW.getTime() + days * DAY).toISOString()

type Row = Record<string, unknown>
let db: FakeDb

function document(id: string, kind: string, overrides: Row = {}): Row {
  return {
    id,
    kind,
    status: 'sent',
    title: kind === 'private_booking_contract' ? 'Private booking contract' : 'Food agreement',
    subject_type: 'private_booking',
    subject_id: 'pb-1',
    context: {},
    sent_at: daysAgo(4),
    expires_at: inDays(26),
    created_by: 'user-1',
    final_pdf_path: null,
    completion_applied_at: null,
    ...overrides,
  }
}

function party(id: string, documentId: string, overrides: Row = {}): Row {
  return { id, document_id: documentId, status: 'pending', name: 'Alex Guest', email: 'alex@example.com', reminder_count: 0, role: 'customer', ...overrides }
}

function booking(overrides: Row = {}): Row {
  return {
    id: 'pb-1',
    status: 'confirmed',
    waiver_status: 'pending',
    outside_food: true,
    contract_accepted_at: null,
    contract_acceptance_method: null,
    ...overrides,
  }
}

function seed(seedRows: Record<string, Row[]>): void {
  db = createFakeDb({
    signing_events: [],
    private_booking_send_idempotency: [],
    private_booking_audit: [],
    ...seedRows,
  })
  mocks.client = { ...db.client, auth: { admin: { getUserById: async () => ({ data: { user: { email: 'sender@example.test' } } }) } } }
}

/** What the real resendSigningLink leaves behind: the count and a 'reminded' line on the trail. */
function resendLikeTheRealOne(at: Date): void {
  mocks.resend.mockImplementation(async ({ partyId }: { partyId: string }) => {
    const row = db.rows('signing_parties').find((entry) => entry.id === partyId) as Row
    await db.client.from('signing_parties').update({ reminder_count: (row.reminder_count as number) + 1 }).eq('id', partyId)
    await db.client.from('signing_events').insert({ document_id: row.document_id, party_id: partyId, event: 'reminded', occurred_at: at.toISOString() })
  })
}

const remindedParties = (): string[] => mocks.resend.mock.calls.map((call) => call[0].partyId).sort()

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendEmail.mockResolvedValue({ success: true })
  mocks.alert.mockResolvedValue(undefined)
  resendLikeTheRealOne(NOW)
})

describe('a contract that no longer needs a signature is not chased', () => {
  const contractCase = (bookingOverrides: Row): void =>
    seed({
      signing_documents: [document('contract', 'private_booking_contract')],
      signing_parties: [party('p-contract', 'contract')],
      private_bookings: [booking(bookingOverrides)],
    })

  it('still chases a contract that has been sent and not accepted', async () => {
    contractCase({})
    const run = await runSigningReminders(NOW)
    expect(remindedParties()).toEqual(['p-contract'])
    expect(run).toMatchObject({ remindersSent: 1, stopped: 0, held: 0, errors: [] })
  })

  it.each([
    ['signature', 'e_signature'],
    ['paying the deposit', 'deposit_payment'],
  ])('does not chase a contract accepted by %s', async (_label, method) => {
    contractCase({ contract_accepted_at: '2026-10-18T10:00:00.000Z', contract_acceptance_method: method })
    const run = await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
    expect(run).toMatchObject({ remindersSent: 0, stopped: 1, errors: [] })
    // The request itself stands: only the chasing stops, so the link still works.
    expect(db.rows('signing_documents')[0].status).toBe('sent')
  })

  it.each(['signed_paper', 'written_confirmation'])('does not chase a contract accepted another way (%s)', async (method) => {
    contractCase({ contract_accepted_at: '2026-10-18T10:00:00.000Z', contract_acceptance_method: method })
    await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
  })

  it('does not chase a contract for a cancelled booking', async () => {
    contractCase({ status: 'cancelled' })
    const run = await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
    expect(run.withdrawn).toBe(1)
  })

  it('does not chase a contract for a completed booking', async () => {
    contractCase({ status: 'completed' })
    const run = await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
    expect(run).toMatchObject({ stopped: 1, errors: [] })
  })

  it('still chases a contract when the deposit was paid before it went out (nothing accepted it)', async () => {
    contractCase({ contract_accepted_at: null, contract_acceptance_method: null, deposit_paid_date: '2026-10-10' })
    await runSigningReminders(NOW)
    expect(remindedParties()).toEqual(['p-contract'])
  })

  it('does not chase when the booking cannot be read, and reports it', async () => {
    contractCase({})
    db.failNext({ table: 'private_bookings', operation: 'select', message: 'timeout', times: 2 })
    const run = await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
    expect(run.errors.length).toBeGreaterThan(0)
  })
})

describe('the food agreement is chased until it is signed or the booking ends', () => {
  const foodCase = (bookingOverrides: Row): void =>
    seed({
      signing_documents: [document('food', 'private_booking_waiver')],
      signing_parties: [party('p-food', 'food')],
      private_bookings: [booking(bookingOverrides)],
    })

  it('is chased while the booking is going ahead, even if the contract was accepted', async () => {
    foodCase({ contract_accepted_at: '2026-10-18T10:00:00.000Z', contract_acceptance_method: 'deposit_payment' })
    await runSigningReminders(NOW)
    expect(remindedParties()).toEqual(['p-food'])
  })

  it('is not chased once the booking is completed', async () => {
    foodCase({ status: 'completed' })
    const run = await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
    expect(run.stopped).toBe(1)
  })

  it('is not chased once the booking is cancelled', async () => {
    foodCase({ status: 'cancelled' })
    await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
  })

  it('is not chased once it has been recorded as signed by staff', async () => {
    foodCase({ waiver_status: 'signed' })
    await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
  })
})

describe('one automatic reminder a day to a booking customer', () => {
  const pair = (): void =>
    seed({
      // Listed food agreement first on purpose: the contract must still be the one that goes.
      signing_documents: [document('food', 'private_booking_waiver'), document('contract', 'private_booking_contract')],
      signing_parties: [party('p-food', 'food'), party('p-contract', 'contract')],
      private_bookings: [booking()],
    })

  it('sends the contract reminder and holds the food agreement reminder to the next day, without using up its count', async () => {
    pair()

    const first = await runSigningReminders(NOW)

    expect(remindedParties()).toEqual(['p-contract'])
    expect(first).toMatchObject({ remindersSent: 1, held: 1, errors: [] })
    const food = db.rows('signing_parties').find((row) => row.id === 'p-food') as Row
    expect(food.reminder_count).toBe(0)

    // Tomorrow the contract is up to date, so the food agreement is next.
    vi.clearAllMocks()
    const tomorrow = new Date(NOW.getTime() + DAY)
    resendLikeTheRealOne(tomorrow)
    const second = await runSigningReminders(tomorrow)
    expect(remindedParties()).toEqual(['p-food'])
    expect(second).toMatchObject({ remindersSent: 1, held: 0, errors: [] })
  })

  it('a second run on the same morning sends nothing more (the literal second run)', async () => {
    pair()
    await runSigningReminders(NOW)
    vi.clearAllMocks()
    resendLikeTheRealOne(NOW)
    const again = await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
    expect(again).toMatchObject({ remindersSent: 0, held: 1 })
  })

  it('holds a signing reminder to the next day on a day a balance reminder went, and does not use its count', async () => {
    seed({
      signing_documents: [document('contract', 'private_booking_contract')],
      signing_parties: [party('p-contract', 'contract')],
      private_bookings: [booking()],
      private_booking_send_idempotency: [
        { idempotency_key: 'pb-1:balance_reminder_21day:2026-10-26', booking_id: 'pb-1', trigger_type: 'balance_reminder_21day', window_key: '2026-10-26', created_at: '2026-10-20T09:00:04.000Z' },
      ],
    })

    const today = await runSigningReminders(NOW)

    expect(mocks.resend).not.toHaveBeenCalled()
    expect(today).toMatchObject({ remindersSent: 0, held: 1, errors: [] })
    expect((db.rows('signing_parties')[0] as Row).reminder_count).toBe(0)

    const tomorrow = new Date(NOW.getTime() + DAY)
    resendLikeTheRealOne(tomorrow)
    await runSigningReminders(tomorrow)
    expect(remindedParties()).toEqual(['p-contract'])
  })

  it('holds on a day a deposit reminder email went (the booking timeline line)', async () => {
    seed({
      signing_documents: [document('contract', 'private_booking_contract')],
      signing_parties: [party('p-contract', 'contract')],
      private_bookings: [booking()],
      private_booking_audit: [{ id: 'a1', booking_id: 'pb-1', action: 'email_sent', new_value: 'private_booking_deposit_reminder_3day', performed_at: '2026-10-20T09:00:09.000Z' }],
    })
    const run = await runSigningReminders(NOW)
    expect(mocks.resend).not.toHaveBeenCalled()
    expect(run.held).toBe(1)
  })

  it('is not held by the day-before event reminder, which is not a reminder under this rule', async () => {
    seed({
      signing_documents: [document('contract', 'private_booking_contract')],
      signing_parties: [party('p-contract', 'contract')],
      private_bookings: [booking()],
      private_booking_send_idempotency: [
        { idempotency_key: 'pb-1:event_reminder_1d:2026-10-21', booking_id: 'pb-1', trigger_type: 'event_reminder_1d', window_key: '2026-10-21', created_at: '2026-10-20T09:00:04.000Z' },
      ],
    })
    await runSigningReminders(NOW)
    expect(remindedParties()).toEqual(['p-contract'])
  })

  it('holds the reminder, and says so, when today\'s record cannot be read', async () => {
    seed({
      signing_documents: [document('contract', 'private_booking_contract')],
      signing_parties: [party('p-contract', 'contract')],
      private_bookings: [booking()],
    })
    db.failNext({ table: 'private_booking_send_idempotency', operation: 'select', message: 'connection reset' })

    const run = await runSigningReminders(NOW)

    expect(mocks.resend).not.toHaveBeenCalled()
    expect(run.held).toBe(1)
    expect(run.errors).toHaveLength(1)
    expect(run.errors[0]).toContain('held until tomorrow')
    expect((db.rows('signing_parties')[0] as Row).reminder_count).toBe(0)
  })

  it('leaves documents that are not about a private booking out of it', async () => {
    seed({
      signing_documents: [document('job', 'job_offer', { subject_type: 'recruitment_application', subject_id: 'app-1' })],
      signing_parties: [party('p-job', 'job', { role: 'candidate' })],
      recruitment_applications: [{ id: 'app-1', status: 'offered' }],
    })
    db.failNext({ table: 'private_booking_send_idempotency', operation: 'select', message: 'would hold a private booking' })
    await runSigningReminders(NOW)
    expect(remindedParties()).toEqual(['p-job'])
  })
})
