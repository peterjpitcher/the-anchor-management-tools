import { createClient } from '@/lib/supabase/server'
import type { createAdminClient } from '@/lib/supabase/admin'
import { canIssueEventRefund } from '@/lib/events/refund-permissions'

// Helpers shared by the staff event booking actions (src/app/actions/event-booking*.ts).

export type SmsSafetyMeta =
  | {
      success: boolean
      code: string | null
      logFailure: boolean
  }
  | null

export function toMoney(value: number): number {
  return Number(value.toFixed(2))
}

export function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

export async function resolveEventRefundActor(
  supabase: ReturnType<typeof createAdminClient>
): Promise<{ userId: string | null; email: string | null; mayRefund: boolean }> {
  const authClient = await createClient()
  const { data: { user } } = await authClient.auth.getUser()
  let roleNames: string[] = []
  if (user?.id) {
    const { data: roleRows } = await supabase.rpc('get_user_roles', { p_user_id: user.id })
    roleNames = ((roleRows as Array<{ role_name?: string }> | null) ?? [])
      .map((row) => row.role_name)
      .filter((name): name is string => typeof name === 'string')
  }
  return {
    userId: user?.id ?? null,
    email: user?.email ?? null,
    mayRefund: canIssueEventRefund({ email: user?.email, roleNames })
  }
}

export async function computeEventBookingRefundable(
  supabase: ReturnType<typeof createAdminClient>,
  bookingId: string
): Promise<{ amountPaid: number; alreadyRefunded: number; maxRefundable: number; barRefundable: number; paypalRefundable: number }> {
  const [paidResult, refundResult] = await Promise.all([
    // Fully refunded charges count as taken: their refund rows are subtracted below, once.
    supabase.from('payments').select('amount, payment_provider')
      .eq('event_booking_id', bookingId)
      .in('charge_type', ['prepaid_event', 'seat_increase'])
      .in('status', ['succeeded', 'partially_refunded', 'refunded']),
    supabase.from('payments').select('amount, payment_provider')
      .eq('event_booking_id', bookingId)
      .eq('charge_type', 'refund')
      .in('status', ['refunded', 'pending', 'succeeded'])
  ])
  if (paidResult.error) throw paidResult.error
  if (refundResult.error) throw refundResult.error
  const sum = (rows: Array<{ amount: unknown }>) => rows.reduce((total, row) => total + Math.max(0, Number(row.amount || 0)), 0)
  const paidRows = paidResult.data || []
  const refundRows = refundResult.data || []
  const amountPaid = sum(paidRows)
  const alreadyRefunded = sum(refundRows)
  const maxRefundable = toMoney(Math.max(0, amountPaid - alreadyRefunded))
  // Money taken at the bar (cash or card terminal) goes back across the bar and is recorded by
  // hand; PayPal can only return what PayPal took (BK-135).
  const barRefundable = toMoney(Math.min(maxRefundable, Math.max(0,
    sum(paidRows.filter((row) => row.payment_provider === 'manual')) - sum(refundRows.filter((row) => row.payment_provider === 'manual'))
  )))
  return {
    amountPaid: toMoney(amountPaid),
    alreadyRefunded: toMoney(alreadyRefunded),
    maxRefundable,
    barRefundable,
    paypalRefundable: toMoney(Math.max(0, maxRefundable - barRefundable))
  }
}
