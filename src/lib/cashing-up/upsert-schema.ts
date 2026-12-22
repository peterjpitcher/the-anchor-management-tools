// src/lib/cashing-up/upsert-schema.ts
//
// The checks on a cash-up the daily screen sends to save or submit. The client's `status` is
// never read: the server works the status out itself (see resolveCashupSaveStatus in the
// cashing-up actions), so a save can never approve or lock a day. Amounts must be finite and are
// rounded to whole pence; the date must be a real YYYY-MM-DD; the site must be a UUID.

import { z } from 'zod'
import { isValidIsoDate } from '@/lib/dateUtils'
import type { UpsertCashupSessionDTO } from '@/types/cashing-up'

/** Far above any real day's takings: a bigger figure is a typing slip, not money. */
const MAX_AMOUNT = 10_000_000

const roundToPence = (value: number): number => Math.round(value * 100) / 100

const amount = z
  .number({ invalid_type_error: 'Amounts must be numbers' })
  .finite('Amounts must be finite numbers')
  .refine((value) => Math.abs(value) < MAX_AMOUNT, 'An amount is too large')
  .transform(roundToPence)

const nonNegativeAmount = z
  .number({ invalid_type_error: 'Amounts must be numbers' })
  .finite('Amounts must be finite numbers')
  .min(0, 'Amounts cannot be negative')
  .refine((value) => value < MAX_AMOUNT, 'An amount is too large')
  .transform(roundToPence)

const upsertCashupSessionSchema = z.object({
  siteId: z.string().uuid('Choose a valid site'),
  sessionDate: z.string().refine(isValidIsoDate, 'The date must be a real date (YYYY-MM-DD)'),
  notes: z.string().max(10_000, 'Notes are too long').nullable().optional(),
  gapNote: z.string().max(10_000, 'Notes are too long').nullable().optional(),
  paymentBreakdowns: z
    .array(
      z.object({
        paymentTypeCode: z.string().trim().min(1).max(40),
        paymentTypeLabel: z.string().max(120),
        expectedAmount: amount,
        countedAmount: amount,
      }),
    )
    .max(20),
  cashCounts: z
    .array(
      z.object({
        denomination: z.number().finite().positive('Cash denomination must be greater than zero'),
        totalAmount: nonNegativeAmount,
      }),
    )
    .max(20),
  salesBreakdowns: z
    .array(
      z.object({
        salesCategory: z.enum(['drinks_sales', 'food_sales', 'other_sales']),
        amount,
      }),
    )
    .max(3)
    .optional(),
  cashCountIncludesFloat: z.boolean().optional(),
})

/** The checked cash-up, without any status: the caller sets it. */
export type ValidatedCashupSession = Omit<UpsertCashupSessionDTO, 'status'>

/** The cash-up with every check passed, or the first problem as a sentence for the screen. */
export function parseUpsertCashupSession(
  input: unknown,
): { success: true; data: ValidatedCashupSession } | { success: false; error: string } {
  const parsed = upsertCashupSessionSchema.safeParse(input)
  if (!parsed.success) {
    return { success: false, error: parsed.error.errors[0]?.message ?? 'The cash-up is not valid' }
  }
  return { success: true, data: parsed.data }
}
