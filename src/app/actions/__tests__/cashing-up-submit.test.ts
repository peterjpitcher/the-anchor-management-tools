import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/services/permission', () => ({
  PermissionService: { checkUserPermission: vi.fn() },
}))
vi.mock('@/services/cashing-up.service', () => ({
  CashingUpService: {
    getSessionByDateAndSite: vi.fn(),
    upsertSession: vi.fn(),
    setDailyTarget: vi.fn(),
  },
}))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { createClient } from '@/lib/supabase/server'
import { PermissionService } from '@/services/permission'
import { CashingUpService } from '@/services/cashing-up.service'
import type { CashupSession, UpsertCashupSessionDTO } from '@/types/cashing-up'
import { setDailyTargetAction, upsertAndSubmitSessionAction, upsertSessionAction } from '../cashing-up'

const SITE_ID = '5e000000-0000-4000-8000-000000000001'

const input: UpsertCashupSessionDTO = {
  siteId: SITE_ID,
  sessionDate: '2026-08-22',
  notes: null,
  paymentBreakdowns: [
    { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 10, countedAmount: 10 },
  ],
  cashCounts: [{ denomination: 10, totalAmount: 10 }],
  salesBreakdowns: [{ salesCategory: 'drinks_sales', amount: 10 }],
}

const storedSession = {
  id: 'session-1',
  site_id: SITE_ID,
  session_date: '2026-08-22',
  status: 'submitted',
  prepared_by_user_id: 'user-1',
  approved_by_user_id: null,
  total_expected_amount: 10,
  total_counted_amount: 10,
  total_variance_amount: 0,
  notes: null,
  created_at: '2026-08-25T08:15:15Z',
  created_by_user_id: 'user-1',
  updated_at: '2026-08-25T08:15:15Z',
  updated_by_user_id: 'user-1',
  cashup_payment_breakdowns: [
    { id: 'p1', cashup_session_id: 'session-1', payment_type_code: 'CASH', payment_type_label: 'Cash', expected_amount: 10, counted_amount: 10, variance_amount: 0 },
  ],
  cashup_cash_counts: [
    { id: 'c1', cashup_session_id: 'session-1', denomination: 10, quantity: 1, total_amount: 10 },
  ],
  cashup_sales_breakdowns: [
    { id: 's1', cashup_session_id: 'session-1', sales_category: 'drinks_sales', amount: 10 },
    { id: 's2', cashup_session_id: 'session-1', sales_category: 'food_sales', amount: 0 },
    { id: 's3', cashup_session_id: 'session-1', sales_category: 'other_sales', amount: 0 },
  ],
} satisfies CashupSession

describe('upsertAndSubmitSessionAction duplicate recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(createClient).mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
    } as never)
    vi.mocked(PermissionService.checkUserPermission).mockResolvedValue(true)
  })

  it('returns the existing submission for an exact retry', async () => {
    vi.mocked(CashingUpService.getSessionByDateAndSite).mockResolvedValue(storedSession as never)

    const result = await upsertAndSubmitSessionAction(input)

    expect(result).toMatchObject({ success: true, data: storedSession, recovered: true })
    expect(CashingUpService.upsertSession).not.toHaveBeenCalled()
  })

  it('does not hide a conflicting cash-up', async () => {
    vi.mocked(CashingUpService.getSessionByDateAndSite).mockResolvedValue({
      ...storedSession,
      created_by_user_id: 'user-2',
    } as never)

    const result = await upsertAndSubmitSessionAction(input)

    expect(result).toEqual({
      success: false,
      error: 'A cash-up for this site and date already exists. Refresh the page to view it.',
    })
  })

  it('recovers when another request creates the same session during submission', async () => {
    vi.mocked(CashingUpService.getSessionByDateAndSite)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(storedSession as never)
    vi.mocked(CashingUpService.upsertSession).mockRejectedValue({
      code: 'P0001',
      details: null,
      hint: null,
      message: 'A session for this site and date already exists.',
    })

    const result = await upsertAndSubmitSessionAction(input)

    expect(result).toMatchObject({ success: true, data: storedSession, recovered: true })
  })
})

describe('upsertAndSubmitSessionAction sales and takings gap (BK-119, D33)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(createClient).mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
    } as never)
    vi.mocked(PermissionService.checkUserPermission).mockResolvedValue(true)
    vi.mocked(CashingUpService.getSessionByDateAndSite).mockResolvedValue(null)
    vi.mocked(CashingUpService.upsertSession).mockResolvedValue(storedSession as never)
  })

  const withGap = (gapNote?: string | null): UpsertCashupSessionDTO => ({
    ...input,
    notes: 'Auto-detected: Quiz night',
    gapNote,
    salesBreakdowns: [{ salesCategory: 'drinks_sales', amount: 130 }],
    paymentBreakdowns: [{ paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 10, countedAmount: 10 }],
  })

  it('refuses to submit a gap over £5 that the member of staff has not explained', async () => {
    const result = await upsertAndSubmitSessionAction(withGap('   '))

    expect(result).toEqual({
      success: false,
      error: 'Till sales are £120.00 more than takings. Say why in the notes before submitting (any gap over £5.00).',
    })
    expect(CashingUpService.upsertSession).not.toHaveBeenCalled()
  })

  it('submits once the gap is explained', async () => {
    const result = await upsertAndSubmitSessionAction(withGap('Private hire balance paid by bank'))

    expect(result).toMatchObject({ success: true })
    expect(CashingUpService.upsertSession).toHaveBeenCalledTimes(1)
  })

  it('needs no note for a gap of £5 or less', async () => {
    const result = await upsertAndSubmitSessionAction({
      ...withGap(null),
      salesBreakdowns: [{ salesCategory: 'drinks_sales', amount: 15 }],
    })

    expect(result).toMatchObject({ success: true })
  })
})


describe('saving a cash-up never takes its status from the screen (C2)', () => {
  let existingRow: { status: string; voided_at: string | null } | null
  let permissions: Record<string, boolean>

  beforeEach(() => {
    vi.clearAllMocks()
    existingRow = null
    permissions = { create: true, edit: true, submit: true, approve: false }
    const readChain = {
      select: () => readChain,
      eq: () => readChain,
      maybeSingle: async () => ({ data: existingRow, error: null }),
    }
    vi.mocked(createClient).mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
      from: () => readChain,
    } as never)
    vi.mocked(PermissionService.checkUserPermission).mockImplementation(
      async (_module: string, action: string) => permissions[action] ?? false,
    )
    vi.mocked(CashingUpService.getSessionByDateAndSite).mockResolvedValue(null)
    vi.mocked(CashingUpService.upsertSession).mockResolvedValue(storedSession as never)
  })

  const savedStatus = () => vi.mocked(CashingUpService.upsertSession).mock.calls[0]?.[1].status

  it('saves a new day as a draft even when the screen says approved', async () => {
    const result = await upsertSessionAction({ ...input, status: 'approved' })
    expect(result).toMatchObject({ success: true })
    expect(savedStatus()).toBe('draft')
  })

  it('saves an existing submitted day as a draft, ignoring a locked status from the screen', async () => {
    existingRow = { status: 'submitted', voided_at: null }
    await upsertSessionAction({ ...input, status: 'locked' }, 'session-1')
    expect(savedStatus()).toBe('draft')
  })

  it('refuses to change an approved day without approve permission', async () => {
    existingRow = { status: 'approved', voided_at: null }
    const result = await upsertSessionAction(input, 'session-1')
    expect(result).toEqual({
      success: false,
      error: 'This day is approved. Only someone who can approve cash-ups can change it.',
    })
    expect(CashingUpService.upsertSession).not.toHaveBeenCalled()
  })

  it('keeps an approved day approved when an approver saves it, rather than demoting it', async () => {
    existingRow = { status: 'approved', voided_at: null }
    permissions.approve = true
    await upsertSessionAction(input, 'session-1')
    expect(savedStatus()).toBe('approved')
  })

  it('sends an approved day back to submitted when an approver resubmits it', async () => {
    existingRow = { status: 'approved', voided_at: null }
    permissions.approve = true
    await upsertAndSubmitSessionAction(input, 'session-1')
    expect(savedStatus()).toBe('submitted')
  })

  it('refuses a locked or voided day', async () => {
    existingRow = { status: 'locked', voided_at: null }
    expect(await upsertSessionAction(input, 'session-1')).toEqual({ success: false, error: 'Locked sessions cannot be edited' })
    existingRow = { status: 'draft', voided_at: '2026-08-23T10:00:00Z' }
    expect(await upsertSessionAction(input, 'session-1')).toEqual({ success: false, error: 'Voided sessions cannot be edited' })
    expect(CashingUpService.upsertSession).not.toHaveBeenCalled()
  })

  it('refuses a non-finite amount, a bad date and a site that is not a UUID', async () => {
    const bad = (patch: Partial<UpsertCashupSessionDTO>) => upsertSessionAction({ ...input, ...patch })
    expect(await bad({
      paymentBreakdowns: [{ paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: Number.NaN, countedAmount: 1 }],
    })).toMatchObject({ success: false })
    expect(await bad({ sessionDate: '2026-02-30' })).toMatchObject({ success: false })
    expect(await bad({ siteId: 'site-1' })).toMatchObject({ success: false })
    expect(CashingUpService.upsertSession).not.toHaveBeenCalled()
  })

  it('rounds amounts to whole pence', async () => {
    await upsertSessionAction({
      ...input,
      paymentBreakdowns: [{ paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 0.1 + 0.2, countedAmount: 10.005 }],
    })
    const saved = vi.mocked(CashingUpService.upsertSession).mock.calls[0]?.[1]
    expect(saved?.paymentBreakdowns[0]).toMatchObject({ expectedAmount: 0.3, countedAmount: 10.01 })
  })
})

describe('setDailyTargetAction (C10)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(createClient).mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
    } as never)
    vi.mocked(PermissionService.checkUserPermission).mockResolvedValue(true)
  })

  it('refuses a negative or non-finite target and never writes it', async () => {
    expect(await setDailyTargetAction(SITE_ID, '2026-08-22', -5)).toMatchObject({ success: false })
    expect(await setDailyTargetAction(SITE_ID, '2026-08-22', Number.POSITIVE_INFINITY)).toMatchObject({ success: false })
    expect(await setDailyTargetAction(SITE_ID, 'tomorrow', 500)).toMatchObject({ success: false })
    expect(CashingUpService.setDailyTarget).not.toHaveBeenCalled()
  })

  it('writes a valid target', async () => {
    vi.mocked(CashingUpService.setDailyTarget).mockResolvedValue(undefined as never)
    expect(await setDailyTargetAction(SITE_ID, '2026-08-22', 1250)).toEqual({ success: true })
    expect(CashingUpService.setDailyTarget).toHaveBeenCalledWith(expect.anything(), SITE_ID, '2026-08-22', 1250, 'user-1')
  })
})
