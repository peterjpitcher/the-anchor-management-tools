// @vitest-environment node
// Pay change notices: a rate that changes is found by comparing the day before with the day, in
// the same order as the pay calculator (personal rate, then the age band for the age on the day).
// Never invents a rate, one notice per change, leavers skipped. Run under both zones.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  create: vi.fn(),
  prepare: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/service', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/signing/service')>()
  return { ...original, createSigningRequest: mocks.create }
})
vi.mock('@/lib/signing/prepare', () => ({ prepareSigningDocument: mocks.prepare }))

import {
  findPayChanges,
  PAY_NOTICES_FROM,
  resolveRateOn,
  runPayChangeNotices,
  type PayData,
  type PayEmployee,
} from '@/lib/signing/pay-change'

const EMP = '11111111-1111-4111-8111-111111111111'
const BAND_U18 = 'band-u18'
const BAND_18 = 'band-18'
const BAND_21 = 'band-21'

function person(extra: Partial<PayEmployee> = {}): PayEmployee {
  return {
    employee_id: EMP, first_name: 'Sam', last_name: 'Example', email_address: 'sam@example.com',
    date_of_birth: '2007-06-15', employment_start_date: '2024-01-08', status: 'Active', employment_end_date: null, ...extra,
  }
}

function data(extra: Partial<PayData> = {}): PayData {
  const rates = (id: string, rows: Array<[string, number]>) => rows.map(([effective_from, hourly_rate]) => ({ band_id: id, hourly_rate, effective_from }))
  return {
    salaried: new Set(),
    overrides: new Map(),
    bands: [
      { id: BAND_U18, label: 'Under 18', min_age: 0, max_age: 17 },
      { id: BAND_18, label: '18 to 20', min_age: 18, max_age: 20 },
      { id: BAND_21, label: '21 and over', min_age: 21, max_age: null },
    ],
    bandRates: new Map([
      [BAND_U18, rates(BAND_U18, [['2027-04-01', 8], ['2026-04-01', 7.55]])],
      [BAND_18, rates(BAND_18, [['2027-04-01', 10.85], ['2026-04-01', 10.0]])],
      [BAND_21, rates(BAND_21, [['2027-04-01', 12.71], ['2026-04-01', 12.21]])],
    ]),
    ...extra,
  }
}

describe('resolveRateOn', () => {
  it('uses the personal rate over the age band', () => {
    const d = data({ overrides: new Map([[EMP, [{ employee_id: EMP, hourly_rate: 13, effective_from: '2026-09-01' }]]]) })
    expect(resolveRateOn(d, person(), '2026-12-13')).toMatchObject({ rate: 13, source: 'override' })
    expect(resolveRateOn(d, person(), '2026-08-31')).toMatchObject({ source: 'age_band' })
  })
  it('uses the age band for the age on the day', () => {
    expect(resolveRateOn(data(), person({ date_of_birth: '2007-06-15' }), '2026-12-13')).toMatchObject({ rate: 10.0, source: 'age_band' })
  })
  it('knows nothing for a salaried worker, no date of birth, or no rate yet', () => {
    expect(resolveRateOn(data({ salaried: new Set([EMP]) }), person(), '2026-12-13')).toBeNull()
    expect(resolveRateOn(data(), person({ date_of_birth: null }), '2026-12-13')).toBeNull()
    expect(resolveRateOn(data({ bandRates: new Map() }), person(), '2026-12-13')).toBeNull()
  })
})

describe('findPayChanges', () => {
  it('finds a new age band rate on the day it starts, and not the day before', () => {
    expect(findPayChanges(data(), person(), ['2027-03-31'])).toEqual([])
    expect(findPayChanges(data(), person(), ['2027-04-01'])).toEqual([
      { employeeId: EMP, effectiveDate: '2027-04-01', oldRate: 10.0, newRate: 10.85, reason: 'age_band_rate' },
    ])
  })

  it('finds a move into another age band on a birthday, with that reason', () => {
    // Turns 21 on 2026-12-13 and moves from the 18 to 20 rate to the 21 and over rate.
    const changes = findPayChanges(data(), person({ date_of_birth: '2005-12-13' }), ['2026-12-12', '2026-12-13'])
    expect(changes).toEqual([{ employeeId: EMP, effectiveDate: '2026-12-13', oldRate: 10.0, newRate: 12.21, reason: 'age_band_birthday' }])
  })

  it('finds the turning-18 change from the under 18 rate', () => {
    const changes = findPayChanges(data(), person({ date_of_birth: '2008-12-13' }), ['2026-12-13'])
    expect(changes).toEqual([{ employeeId: EMP, effectiveDate: '2026-12-13', oldRate: 7.55, newRate: 10.0, reason: 'age_band_birthday' }])
  })

  it('finds a personal rate change when it takes effect', () => {
    const d = data({ overrides: new Map([[EMP, [{ employee_id: EMP, hourly_rate: 11.5, effective_from: '2026-12-14' }]]]) })
    expect(findPayChanges(d, person(), ['2026-12-13'])).toEqual([])
    expect(findPayChanges(d, person(), ['2026-12-14'])).toEqual([
      { employeeId: EMP, effectiveDate: '2026-12-14', oldRate: 10.0, newRate: 11.5, reason: 'personal_rate' },
    ])
  })

  it('sends nothing when the old rate is not known, or the rate is the same', () => {
    // The personal rate is the first rate they have ever had: nothing before it to compare.
    const first = data({ bandRates: new Map(), overrides: new Map([[EMP, [{ employee_id: EMP, hourly_rate: 11, effective_from: '2026-12-14' }]]]) })
    expect(findPayChanges(first, person(), ['2026-12-14'])).toEqual([])
    const same = data({ overrides: new Map([[EMP, [{ employee_id: EMP, hourly_rate: 10, effective_from: '2026-12-14' }]]]) })
    expect(findPayChanges(same, person(), ['2026-12-14'])).toEqual([])
  })

  it('ignores a change on or before their start date, which the agreement already states', () => {
    const d = data({ overrides: new Map([[EMP, [{ employee_id: EMP, hourly_rate: 11.5, effective_from: '2026-12-14' }]]]) })
    expect(findPayChanges(d, person({ employment_start_date: '2026-12-14' }), ['2026-12-14'])).toEqual([])
    expect(findPayChanges(d, person({ employment_start_date: '2026-12-13' }), ['2026-12-14'])).toHaveLength(1)
  })

  it('sends nothing for salaried staff', () => {
    expect(findPayChanges(data({ salaried: new Set([EMP]) }), person(), ['2027-04-01'])).toEqual([])
  })
})

describe('runPayChangeNotices', () => {
  let db: FakeDb

  function seed(options: { employees?: Array<Record<string, unknown>>; overrides?: Array<Record<string, unknown>>; documents?: Array<Record<string, unknown>> } = {}): void {
    const employee = (extra: Record<string, unknown>) => ({ employee_id: EMP, first_name: 'Sam', last_name: 'Example', email_address: 'sam@example.com', date_of_birth: '2007-06-15', employment_start_date: '2024-01-08', status: 'Active', employment_end_date: null, ...extra })
    db = createFakeDb({
      employees: (options.employees ?? [employee({})]).map((row, index) => ({ id: `e${index}`, ...row })),
      employee_pay_settings: [],
      employee_rate_overrides: options.overrides ?? [{ id: 'o1', employee_id: EMP, hourly_rate: 11.5, effective_from: '2027-04-01' }],
      pay_age_bands: [
        { id: BAND_U18, label: 'Under 18', min_age: 0, max_age: 17, is_active: true, sort_order: 1 },
        { id: BAND_18, label: '18 to 20', min_age: 18, max_age: 20, is_active: true, sort_order: 2 },
        { id: BAND_21, label: '21 and over', min_age: 21, max_age: null, is_active: true, sort_order: 3 },
      ],
      pay_band_rates: [
        { id: 'r1', band_id: BAND_18, hourly_rate: 10.0, effective_from: '2026-04-01' },
        { id: 'r2', band_id: BAND_18, hourly_rate: 10.85, effective_from: '2027-04-01' },
      ],
      signing_documents: options.documents ?? [],
    })
    mocks.client = db.client
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    mocks.prepare.mockResolvedValue({ pdf: Buffer.from('pdf'), render: undefined })
    mocks.create.mockImplementation(async (input: { subjectId: string; seriesKey: string }) => {
      await (mocks.client as FakeDb['client']).from('signing_documents').insert({
        id: `doc-${input.seriesKey}`, subject_type: 'employee', subject_id: input.subjectId, kind: 'pay_change_notice', series_key: input.seriesKey, status: 'sent',
      })
      return { documentId: 'd', version: 1, deliveries: [{ partyId: 'p', name: 'Sam', email: 'sam@example.com', email_status: 'sent' }] }
    })
  })
  afterEach(() => vi.useRealTimers())

  it('sends one notice on the day the rate changes, with both rates, and no sender', async () => {
    seed()
    const run = await runPayChangeNotices({ now: new Date('2027-04-01T09:45:00Z') })
    expect(run.sent).toBe(1)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    const call = mocks.create.mock.calls[0][0]
    expect(call).toMatchObject({
      kind: 'pay_change_notice', subjectId: EMP, createdBy: null, seriesKey: 'pay_change:2027-04-01',
      context: { effective_date: '2027-04-01', old_rate: 10, new_rate: 11.5, reason: 'personal_rate' },
    })
    expect(call.summary).toContain('£10.00 to £11.50')
    expect(call.summary).not.toMatch(/undefined|NaN|Invalid Date/)
  })

  it('is idempotent: a second run sends nothing', async () => {
    seed()
    await runPayChangeNotices({ now: new Date('2027-04-01T09:45:00Z') })
    const again = await runPayChangeNotices({ now: new Date('2027-04-02T09:45:00Z') })
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(again.sent).toBe(0)
    expect(again.alreadySent).toBe(1)
  })

  it('catches a change from earlier in the lookback window, and not one before the release date', async () => {
    seed()
    const late = await runPayChangeNotices({ now: new Date('2027-04-05T09:45:00Z') })
    expect(late.sent).toBe(1)
    expect(PAY_NOTICES_FROM <= '2027-04-01').toBe(true)
    vi.clearAllMocks()
    seed({ overrides: [{ id: 'o1', employee_id: EMP, hourly_rate: 11.5, effective_from: '2026-12-10' }] })
    const before = await runPayChangeNotices({ now: new Date('2026-12-13T09:45:00Z') })
    expect(before.changesFound).toBe(0)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('sends a notice for a rate entered late, after its start date has left the window', async () => {
    seed({ overrides: [{ id: 'o1', employee_id: EMP, hourly_rate: 11.5, effective_from: '2027-04-01', created_at: '2027-04-10T08:00:00Z' }] })
    const run = await runPayChangeNotices({ now: new Date('2027-04-10T09:45:00Z') })
    expect(run.sent).toBe(1)
    expect(mocks.create.mock.calls[0][0]).toMatchObject({ seriesKey: 'pay_change:2027-04-01', context: { effective_date: '2027-04-01', old_rate: 10, new_rate: 11.5 } })
    const again = await runPayChangeNotices({ now: new Date('2027-04-11T09:45:00Z') })
    expect(again.sent).toBe(0)
    expect(mocks.create).toHaveBeenCalledTimes(1)
  })

  it('sends a notice for a band rate entered late', async () => {
    seed({ overrides: [] })
    db = createFakeDb({
      employees: [{ id: 'e0', employee_id: EMP, first_name: 'Sam', last_name: 'Example', email_address: 'sam@example.com', date_of_birth: '2007-06-15', employment_start_date: '2024-01-08', status: 'Active', employment_end_date: null }],
      employee_pay_settings: [],
      employee_rate_overrides: [],
      pay_age_bands: [{ id: BAND_18, label: '18 to 20', min_age: 18, max_age: 20, is_active: true, sort_order: 2 }],
      pay_band_rates: [
        { id: 'r1', band_id: BAND_18, hourly_rate: 10.0, effective_from: '2026-04-01', created_at: '2026-03-01T08:00:00Z' },
        { id: 'r2', band_id: BAND_18, hourly_rate: 10.85, effective_from: '2027-04-01', created_at: '2027-04-10T08:00:00Z' },
      ],
      signing_documents: [],
    })
    mocks.client = db.client
    const run = await runPayChangeNotices({ now: new Date('2027-04-10T09:45:00Z') })
    expect(run.sent).toBe(1)
    expect(mocks.create.mock.calls[0][0]).toMatchObject({ seriesKey: 'pay_change:2027-04-01', context: { old_rate: 10, new_rate: 10.85, reason: 'age_band_rate' } })
  })

  it('does not reach back for a rate entered long ago', async () => {
    seed({ overrides: [{ id: 'o1', employee_id: EMP, hourly_rate: 11.5, effective_from: '2027-04-01', created_at: '2027-03-01T08:00:00Z' }] })
    const run = await runPayChangeNotices({ now: new Date('2027-04-20T09:45:00Z') })
    expect(run.changesFound).toBe(0)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('skips leavers and workers past their last day', async () => {
    seed({
      employees: [
        { employee_id: EMP, first_name: 'Sam', last_name: 'Example', email_address: 'sam@example.com', date_of_birth: '2007-06-15', employment_start_date: '2024-01-08', status: 'Former', employment_end_date: '2027-01-01' },
      ],
    })
    const run = await runPayChangeNotices({ now: new Date('2027-04-01T09:45:00Z') })
    expect(run.considered).toBe(0)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('reports a failed send and carries on, never retrying on its own', async () => {
    seed()
    mocks.create.mockRejectedValueOnce(new Error('storage down'))
    const run = await runPayChangeNotices({ now: new Date('2027-04-01T09:45:00Z') })
    expect(run.failed).toBe(1)
    expect(run.errors[0]).toContain('storage down')
    expect(run.errors[0]).not.toContain('sam@example.com')
    expect(mocks.create).toHaveBeenCalledTimes(1)
  })

  it('counts a switched-off email as suspended, not as a failure', async () => {
    seed()
    mocks.create.mockResolvedValueOnce({ documentId: 'd', version: 1, deliveries: [{ partyId: 'p', name: 'Sam', email: 'sam@example.com', email_status: 'failed', code: 'email_suspended' }] })
    const run = await runPayChangeNotices({ now: new Date('2027-04-01T09:45:00Z') })
    expect(run.suspended).toBe(1)
    expect(run.failed).toBe(0)
  })

  it('stops the whole run when the pay data cannot be read, sending nothing', async () => {
    seed()
    db.failNext({ table: 'employee_rate_overrides', operation: 'select', message: 'permission denied' })
    await expect(runPayChangeNotices({ now: new Date('2027-04-01T09:45:00Z') })).rejects.toThrow('Could not work out who has a pay change')
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('does not let one band change notice two people for each other', async () => {
    seed({
      employees: [
        { employee_id: EMP, first_name: 'Sam', last_name: 'Example', email_address: 'sam@example.com', date_of_birth: '2007-06-15', employment_start_date: '2024-01-08', status: 'Active', employment_end_date: null },
        { employee_id: '22222222-2222-4222-8222-222222222222', first_name: 'Alex', last_name: 'Other', email_address: 'alex@example.com', date_of_birth: '2007-01-01', employment_start_date: '2024-01-08', status: 'Active', employment_end_date: null },
      ],
      overrides: [],
    })
    const run = await runPayChangeNotices({ now: new Date('2027-04-01T09:45:00Z') })
    expect(run.sent).toBe(2)
    const subjects = mocks.create.mock.calls.map((call) => call[0].subjectId).sort()
    expect(subjects).toEqual([EMP, '22222222-2222-4222-8222-222222222222'])
  })
})
