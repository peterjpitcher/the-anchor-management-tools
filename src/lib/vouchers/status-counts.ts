import 'server-only'

import type { createAdminClient } from '@/lib/supabase/admin'

type AdminClient = ReturnType<typeof createAdminClient>

/** The stock table's columns, each a count of one type's vouchers. */
export type VoucherStatusCounts = {
  /** Printed cards in a batch marked ready, never a slip batch: what can be handed out. */
  inStock: number
  issued: number
  redeemed: number
  expired: number
  cancelled: number
}

type CountedStatus = keyof VoucherStatusCounts

const COUNTED: CountedStatus[] = ['inStock', 'issued', 'redeemed', 'expired', 'cancelled']

function countQuery(admin: AdminClient, typeId: string, status: CountedStatus) {
  if (status === 'inStock') {
    // A card is stock only once its batch's PDF is ready, and a slip batch is never stock: its
    // cards are printed and handed out on the spot.
    return admin
      .from('vouchers')
      .select('id, batch:voucher_batches!inner(pdf_status, slip)', { count: 'exact', head: true })
      .eq('type_id', typeId)
      .eq('status', 'generated')
      .eq('batch.pdf_status', 'ready')
      .not('batch.slip', 'is', true)
  }
  return admin
    .from('vouchers')
    .select('id', { count: 'exact', head: true })
    .eq('type_id', typeId)
    .eq('status', status)
}

/**
 * Per voucher type, how many are in stock, out, redeemed, expired and cancelled: one count query
 * per type and status, run together, so no voucher row is read. Throws when any count fails,
 * so a caller never shows partial totals.
 */
export async function countVoucherStatusesByType(
  admin: AdminClient,
  typeIds: string[],
  statuses: CountedStatus[] = COUNTED,
): Promise<Map<string, VoucherStatusCounts>> {
  const jobs = typeIds.flatMap((typeId) => statuses.map((status) => ({ typeId, status })))
  const results = await Promise.all(jobs.map(({ typeId, status }) => countQuery(admin, typeId, status)))

  const counts = new Map<string, VoucherStatusCounts>(
    typeIds.map((typeId) => [typeId, { inStock: 0, issued: 0, redeemed: 0, expired: 0, cancelled: 0 }]),
  )
  results.forEach((result, index) => {
    if (result.error) throw new Error(`Voucher count failed: ${result.error.message}`)
    const { typeId, status } = jobs[index]
    counts.get(typeId)![status] = result.count ?? 0
  })
  return counts
}
