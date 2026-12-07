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

const feed = {
  ok: true as const,
  catalogue: {
    generated_at: '2026-12-05T10:00:00Z',
    categories: [{ code: 'mains', name: 'Mains' }],
    products: [{ id: PIE, name: 'Made-up Pie', category_code: 'mains', is_present: true }],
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
})
