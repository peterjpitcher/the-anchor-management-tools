import { NextRequest, NextResponse } from 'next/server'
import { getLondonDateIso, requireFohPermission } from '@/lib/foh/api-auth'
import { logger } from '@/lib/logger'
import { referenceCandidates } from '@/lib/table-bookings/reference-lookup'
import { formatPhoneForStorage, generatePhoneVariants } from '@/lib/utils'
import { shiftIsoDate } from '@/lib/dateUtils'

/**
 * Finds table bookings on any date for the Front of House search (review 19 December 2026), by
 * booking reference or by the guest's phone number, so a guest who has the date wrong can be found
 * without paging through days. Needs table_bookings view, which the FOH login holds; the BOH
 * lookup refuses that login, so this is its own route.
 *
 * `?q=` is a reference (TB-1A2B3C4D, or without the TB-) or a phone number as the guest says it.
 * A phone search lists that guest's bookings from yesterday on, soonest first.
 */

const MAX_RESULTS = 10
const MIN_PHONE_DIGITS = 7

type LookupRow = {
  id: string
  booking_reference: string | null
  booking_date: string
  booking_time: string | null
  party_size: number | null
  status: string | null
  customer: { first_name: string | null; last_name: string | null } | Array<{ first_name: string | null; last_name: string | null }> | null
}

const BOOKING_SELECT =
  'id, booking_reference, booking_date, booking_time, party_size, status, customer:customers!table_bookings_customer_id_fkey(first_name,last_name)'

export type FohBookingLookupResult = {
  id: string
  booking_reference: string | null
  booking_date: string
  booking_time: string | null
  party_size: number | null
  status: string | null
  guest_name: string | null
}

function toResult(row: LookupRow): FohBookingLookupResult {
  const customer = Array.isArray(row.customer) ? row.customer[0] ?? null : row.customer
  const guestName = [customer?.first_name?.trim(), customer?.last_name?.trim()].filter(Boolean).join(' ') || null
  return {
    id: row.id,
    booking_reference: row.booking_reference,
    booking_date: row.booking_date,
    booking_time: row.booking_time,
    party_size: row.party_size,
    status: row.status,
    guest_name: guestName,
  }
}

/** A number as staff type it: digits, spaces and phone punctuation only, and enough digits. */
function isPhoneLikeQuery(value: string): boolean {
  const trimmed = value.trim()
  return /^[+\d\s().-]+$/.test(trimmed) && trimmed.replace(/\D/g, '').length >= MIN_PHONE_DIGITS
}

function phoneVariants(raw: string): string[] {
  const variants = new Set<string>(generatePhoneVariants(raw).filter((value) => value.trim().length > 0))
  try {
    const stored = formatPhoneForStorage(raw)
    variants.add(stored)
    for (const variant of generatePhoneVariants(stored)) variants.add(variant)
  } catch {
    // Not a number that can be stored; the raw variants still get a try.
  }
  return Array.from(variants)
}

export async function GET(request: NextRequest) {
  const auth = await requireFohPermission('view')
  if (!auth.ok) return auth.response

  const query = (request.nextUrl.searchParams.get('q') ?? '').trim()
  if (!query) {
    return NextResponse.json({ error: 'Enter a booking reference or a phone number' }, { status: 400 })
  }

  if (isPhoneLikeQuery(query)) {
    const variants = phoneVariants(query)
    const list = variants.map((value) => `"${value.replace(/"/g, '')}"`).join(',')
    const { data: customers, error: customerError } = await auth.supabase
      .from('customers')
      .select('id')
      .or(`mobile_e164.in.(${list}),mobile_number.in.(${list})`)
      .limit(5)

    if (customerError) {
      logger.error('FOH booking lookup could not search customers by phone', { error: new Error(customerError.message) })
      return NextResponse.json({ error: 'Could not search for that booking. Try again.' }, { status: 500 })
    }

    const customerIds = (customers ?? []).map((row: { id: string }) => row.id).filter(Boolean)
    if (customerIds.length === 0) {
      return NextResponse.json({ success: true, data: [] })
    }

    const fromDate = shiftIsoDate(getLondonDateIso(), -1) ?? getLondonDateIso()
    const { data, error } = await auth.supabase
      .from('table_bookings')
      .select(BOOKING_SELECT)
      .in('customer_id', customerIds)
      .gte('booking_date', fromDate)
      .order('booking_date', { ascending: true })
      .limit(MAX_RESULTS)

    if (error) {
      logger.error('FOH booking lookup could not read bookings by phone', { error: new Error(error.message) })
      return NextResponse.json({ error: 'Could not search for that booking. Try again.' }, { status: 500 })
    }

    return NextResponse.json({ success: true, data: ((data ?? []) as LookupRow[]).map(toResult) })
  }

  const candidates = referenceCandidates(query)
  if (candidates.length === 0) {
    return NextResponse.json({ error: 'Enter a booking reference or a phone number' }, { status: 400 })
  }

  const { data, error } = await auth.supabase
    .from('table_bookings')
    .select(BOOKING_SELECT)
    .in('booking_reference', candidates)
    .limit(1)

  if (error) {
    logger.error('FOH booking lookup could not read bookings by reference', { error: new Error(error.message) })
    return NextResponse.json({ error: 'Could not search for that booking. Try again.' }, { status: 500 })
  }

  return NextResponse.json({ success: true, data: ((data ?? []) as LookupRow[]).map(toResult) })
}
