import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

/**
 * A14: setting the till's rules on a voucher type. The words the card prints are written on the
 * server from the till's own names, a rule can name only what the till lists, and with the till's
 * product list unreadable nothing is saved. Products are made up.
 */

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/lib/till/catalogue', () => ({ getTillCatalogue: vi.fn() }))

import { updateVoucherTypeTillRules } from '@/app/actions/vouchers'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { getTillCatalogue } from '@/lib/till/catalogue'
import { TILL_PRODUCT_LIST_UNREADABLE } from '@/lib/vouchers/till-rules'

const PIE = '11111111-1111-4111-8111-111111111111'
const OTHER = '99999999-9999-4999-8999-999999999999'

const MIXER = '44444444-4444-4444-8444-444444444444'

const feed = {
  ok: true as const,
  catalogue: {
    generated_at: '2026-12-05T10:00:00Z',
    categories: [
      { code: 'mains', name: 'Mains' },
      { code: 'gin', name: 'Gin' },
    ],
    products: [
      { id: PIE, name: 'Made-up Pie', category_code: 'mains', is_present: true },
      { id: MIXER, name: 'Made-up Tonic', category_code: 'mains', is_present: true },
    ],
  },
}

const goodRules = { productIds: [PIE], categoryCodes: ['mains'], weekdays: [1, 2, 3, 4, 5], timeFrom: '12:00', timeTo: '15:00' }

let update: Mock
let updateResult: { data: unknown; error: unknown }

beforeEach(() => {
  vi.clearAllMocks()
  ;(getCurrentUser as unknown as Mock).mockResolvedValue({ user: { id: 'user-1', email: 'sam@example.com', user_metadata: { full_name: 'Sam Manager' } } })
  ;(checkUserPermission as unknown as Mock).mockResolvedValue(true)
  ;(getTillCatalogue as unknown as Mock).mockResolvedValue(feed)
  updateResult = { data: { id: 'test_type' }, error: null }
  update = vi.fn()
  const chain: Record<string, unknown> = {}
  chain.update = update.mockReturnValue(chain)
  chain.eq = vi.fn(() => chain)
  chain.select = vi.fn(() => chain)
  chain.maybeSingle = vi.fn(async () => updateResult)
  ;(createAdminClient as unknown as Mock).mockReturnValue({ from: vi.fn(() => chain) })
})

describe('updateVoucherTypeTillRules', () => {
  it('writes the six columns with words made from the till names, and audits it', async () => {
    const result = await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules })

    expect(result).toEqual({
      success: true,
      data: { text: 'Only on: Mains and Made-up Pie. Monday to Friday, 12:00 to 15:00.' },
    })
    expect(update).toHaveBeenCalledWith({
      till_product_ids: [PIE],
      till_category_codes: ['mains'],
      till_weekdays: [1, 2, 3, 4, 5],
      till_time_from: '12:00',
      till_time_to: '15:00',
      till_rules_text: 'Only on: Mains and Made-up Pie. Monday to Friday, 12:00 to 15:00.',
    })
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user-1', operation_type: 'update_till_rules', resource_id: 'test_type', operation_status: 'success' })
    )
  })

  it('clears the rules with empty ones, and no words', async () => {
    const result = await updateVoucherTypeTillRules({
      typeId: 'test_type',
      rules: { productIds: [], categoryCodes: [], weekdays: [], timeFrom: null, timeTo: null },
    })
    expect(result).toEqual({ success: true, data: { text: null } })
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ till_rules_text: null, till_time_from: null, till_weekdays: [] }))
  })

  it('refuses without the vouchers manage permission, and reads nothing', async () => {
    ;(checkUserPermission as unknown as Mock).mockResolvedValue(false)
    const result = await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules })
    expect(result.error).toMatch(/permission/i)
    expect(getTillCatalogue).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('fails closed when the till product list cannot be read: nothing is saved', async () => {
    ;(getTillCatalogue as unknown as Mock).mockResolvedValue({ ok: false, reason: 'unreachable' })
    const result = await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules })
    expect(result).toEqual({ error: TILL_PRODUCT_LIST_UNREADABLE })
    expect(update).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses a product or category the till does not list', async () => {
    const product = await updateVoucherTypeTillRules({ typeId: 'test_type', rules: { ...goodRules, productIds: [OTHER] } })
    expect(product.error).toMatch(/product you chose/)
    const category = await updateVoucherTypeTillRules({ typeId: 'test_type', rules: { ...goodRules, categoryCodes: ['nope'] } })
    expect(category.error).toMatch(/category you chose/)
    expect(update).not.toHaveBeenCalled()
  })

  it('refuses rules that do not parse, a window with one end, and a weekday of 7', async () => {
    expect((await updateVoucherTypeTillRules({ typeId: 'test_type', rules: { ...goodRules, timeTo: null } })).error).toBeTruthy()
    expect((await updateVoucherTypeTillRules({ typeId: 'test_type', rules: { ...goodRules, weekdays: [7] } })).error).toBeTruthy()
    expect((await updateVoucherTypeTillRules({ typeId: '', rules: goodRules })).error).toBeTruthy()
    expect((await updateVoucherTypeTillRules('nonsense')).error).toBeTruthy()
    expect(update).not.toHaveBeenCalled()
  })

  it('says so when the type does not exist, and when the database fails', async () => {
    updateResult = { data: null, error: null }
    expect((await updateVoucherTypeTillRules({ typeId: 'ghost', rules: goodRules })).error).toBe('Voucher type not found.')

    updateResult = { data: null, error: { message: 'boom' } }
    const failed = await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules })
    expect(failed.error).toBe('Could not save the rules. Try again.')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('leaves the stored offer and the printed setting alone when the caller sends neither (the shape before L15 part C)', async () => {
    await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules })
    const written = update.mock.calls[0][0] as Record<string, unknown>
    for (const column of [
      'till_offer_kind',
      'till_offer_percent',
      'till_offer_max_items',
      'till_extra_with_category_codes',
      'till_extra_product_ids',
      'till_rules_printed',
    ]) {
      expect(written, column).not.toHaveProperty(column)
    }
    const audit = (logAuditEvent as unknown as Mock).mock.calls[0][0]
    expect(JSON.stringify(audit)).not.toContain('offer')
  })

  it('sets a free offer with a mixer: all five offer columns, checked against the till list, and audited', async () => {
    const offer = { kind: 'free', percent: null, maxItems: 1, extra: { withCategoryCodes: ['gin'], productIds: [MIXER] } }
    const result = await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules, offer, rulesPrinted: false })

    expect(result.success).toBe(true)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        till_offer_kind: 'free',
        till_offer_percent: null,
        till_offer_max_items: 1,
        till_extra_with_category_codes: ['gin'],
        till_extra_product_ids: [MIXER],
        till_rules_printed: false,
      })
    )
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_type: 'update_till_rules',
        additional_info: expect.objectContaining({ offer, rules_printed: false }),
      })
    )
  })

  it('switching a free offer to a percentage writes every offer column, so no stale extras stay behind', async () => {
    await updateVoucherTypeTillRules({
      typeId: 'test_type',
      rules: goodRules,
      offer: { kind: 'percent', percent: 20, maxItems: 6, extra: null },
    })
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        till_offer_kind: 'percent',
        till_offer_percent: 20,
        till_offer_max_items: 6,
        till_extra_with_category_codes: [],
        till_extra_product_ids: [],
      })
    )
  })

  it('clears the offer with offer null (its value, as printed)', async () => {
    await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules, offer: null })
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        till_offer_kind: null,
        till_offer_percent: null,
        till_offer_max_items: null,
        till_extra_with_category_codes: [],
        till_extra_product_ids: [],
      })
    )
  })

  it('refuses an offer that breaks the contract, and saves nothing', async () => {
    const bad = [
      { kind: 'free', percent: null, maxItems: null, extra: null },
      { kind: 'free', percent: null, maxItems: 51, extra: null },
      { kind: 'percent', percent: 101, maxItems: null, extra: null },
      { kind: 'percent', percent: 10, maxItems: null, extra: { withCategoryCodes: ['gin'], productIds: [MIXER] } },
      { kind: 'free', percent: null, maxItems: 1, extra: { withCategoryCodes: ['gin'], productIds: [] } },
    ]
    for (const offer of bad) {
      expect((await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules, offer })).error, JSON.stringify(offer)).toBeTruthy()
    }
    expect((await updateVoucherTypeTillRules({ typeId: 'test_type', rules: goodRules, rulesPrinted: 'yes' })).error).toBeTruthy()
    expect(update).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses a free offer on a type with no products or categories, which would make anything free', async () => {
    const result = await updateVoucherTypeTillRules({
      typeId: 'test_type',
      rules: { ...goodRules, productIds: [], categoryCodes: [] },
      offer: { kind: 'free', percent: null, maxItems: 1, extra: null },
    })
    expect(result.error).toMatch(/Choose the products or categories/)
    expect(update).not.toHaveBeenCalled()
  })

  it('refuses a mixer product or a mixer category the till does not list', async () => {
    const free = (extra: unknown) => ({ kind: 'free', percent: null, maxItems: 1, extra })
    const product = await updateVoucherTypeTillRules({
      typeId: 'test_type',
      rules: goodRules,
      offer: free({ withCategoryCodes: ['gin'], productIds: [OTHER] }),
    })
    expect(product.error).toMatch(/mixer you chose/)
    const category = await updateVoucherTypeTillRules({
      typeId: 'test_type',
      rules: goodRules,
      offer: free({ withCategoryCodes: ['nope'], productIds: [MIXER] }),
    })
    expect(category.error).toMatch(/category the mixer goes with/)
    expect(update).not.toHaveBeenCalled()
  })

  it('fails closed with the till list unreadable, offer or not: nothing is saved', async () => {
    ;(getTillCatalogue as unknown as Mock).mockResolvedValue({ ok: false, reason: 'unreachable' })
    const result = await updateVoucherTypeTillRules({
      typeId: 'test_type',
      rules: goodRules,
      offer: { kind: 'free', percent: null, maxItems: 1, extra: null },
    })
    expect(result).toEqual({ error: TILL_PRODUCT_LIST_UNREADABLE })
    expect(update).not.toHaveBeenCalled()
  })

  it('shows the user an error when the database fails saving an offer, and audits nothing', async () => {
    updateResult = { data: null, error: { message: 'check constraint violated' } }
    const result = await updateVoucherTypeTillRules({
      typeId: 'test_type',
      rules: goodRules,
      offer: { kind: 'free', percent: null, maxItems: 1, extra: null },
    })
    expect(result).toEqual({ error: 'Could not save the rules. Try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
