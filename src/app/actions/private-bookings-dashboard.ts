'use server'

import { getCurrentUser } from '@/lib/supabase/current-user'
import type { PrivateBookingWithDetails, BookingStatus } from '@/types/private-bookings'
import { PrivateBookingService } from '@/services/private-bookings'
import { PermissionService } from '@/services/permission'
import { getErrorMessage } from '@/lib/errors';
import { hasPrivateBookingPermission } from '@/lib/private-bookings/permissions'
import { applyPrivateBookingPricingVisibility, canViewPrivateBookingPricing } from '@/lib/private-bookings/pricing-visibility'

/**
 * The private_bookings actions this user holds that matter to the list. Each check is a cached
 * lookup (PermissionService), and super_admin passes every one.
 */
async function loadListActions(userId: string): Promise<Set<string>> {
  const names = ['view', 'manage', 'view_pricing'] as const
  const results = await Promise.all(
    names.map((action) => PermissionService.checkUserPermission('private_bookings', action, userId)),
  )
  return new Set(names.filter((_, index) => results[index]))
}

interface FetchOptions {
  /** 'active' is a draft or confirmed booking (the list's default); 'all' includes cancelled. */
  status?: BookingStatus | 'active' | 'all'
  dateFilter?: 'all' | 'upcoming' | 'past'
  search?: string
  page?: number
  pageSize?: number
  includeCancelled?: boolean
  /** Only bookings waiting on staff or a manager (next-step.ts), across every page. */
  needsAttention?: boolean
}

export type PrivateBookingDashboardItem = PrivateBookingWithDetails & {
  is_date_tbd?: boolean
  internal_notes?: string
  balance_remaining?: number
}

type CalendarBooking = {
  id: string
  customer_name: string
  event_date: string
  start_time: string
  end_time: string | null
  end_time_next_day: boolean | null
  status: BookingStatus
  event_type: string | null
  guest_count: number | null
}

export async function fetchPrivateBookings(options: FetchOptions) {
  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Authentication required' }
  }

  // The same rule as the page: view or manage (it used to be view only here, so a manage-only
  // user passed the page and was then refused the rows).
  const actions = await loadListActions(user.id)
  if (!hasPrivateBookingPermission(actions, 'view')) {
    return { error: 'You do not have permission to view private bookings' }
  }

  try {
    const { data, totalCount, attentionCount } = await PrivateBookingService.fetchPrivateBookings(options);
    return {
      success: true as const,
      // Staff without view_pricing never receive the money (owner decision, 19 December 2026).
      data: applyPrivateBookingPricingVisibility(data, canViewPrivateBookingPricing(actions)),
      totalCount: totalCount,
      /** Every booking waiting on staff or a manager, across all pages; null when it could not be worked out. */
      attentionCount,
    };
  } catch (error: unknown) {
    console.error('Unexpected error fetching private bookings', error)
    return { error: getErrorMessage(error) }
  }
}

export async function fetchPrivateBookingsForCalendar() {
  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Authentication required' }
  }

  if (!hasPrivateBookingPermission(await loadListActions(user.id), 'view')) {
    return { error: 'You do not have permission to view private bookings' }
  }

  try {
    const { data } = await PrivateBookingService.fetchPrivateBookingsForCalendar();
    const calendarData: CalendarBooking[] = (data || []).map((booking) => ({
      id: booking.id,
      customer_name: booking.customer_name || booking.customer_first_name || 'Unknown',
      event_date: booking.event_date,
      start_time: booking.start_time || '00:00',
      end_time: booking.end_time ?? null,
      end_time_next_day: booking.end_time_next_day ?? null,
      status: booking.status,
      event_type: booking.event_type ?? null,
      guest_count: booking.guest_count ?? null
    }))
    return {
      success: true as const,
      data: calendarData
    }
  } catch (error: unknown) {
    console.error('Error fetching bookings for calendar', error)
    return { error: getErrorMessage(error) }
  }
}
