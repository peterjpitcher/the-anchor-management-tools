import { formatTime12Hour } from "@/lib/dateUtils";
import type { PrivateBookingWithDetails, BookingStatus, PrivateBookingItem } from "@/types/private-bookings";
import { toast } from "@/ds";
import { formatCurrency } from '@/lib/format';

/**
 * Constants and helpers shared by the private booking page and its sections.
 */

// Status labels. Colours come from the shared private booking status map.
export const statusConfig: Record<BookingStatus, { label: string }> = {
  draft: { label: "Draft" },
  confirmed: { label: "Confirmed" },
  completed: { label: "Completed" },
  cancelled: { label: "Cancelled" },
};

export const PAYMENT_METHODS = [
  { value: "card", label: "Card" },
  { value: "cash", label: "Cash" },
  { value: "invoice", label: "Invoice" },
] as const;

export const ITEM_TYPE_OPTIONS = [
  { id: "space", label: "Space" },
  { id: "catering", label: "Catering" },
  { id: "vendor", label: "Vendor" },
  { id: "electricity", label: "Electricity" },
  { id: "other", label: "Other" },
];

export const DISCOUNT_TYPE_OPTIONS = [
  { id: "percent", label: "Percentage" },
  { id: "fixed", label: "Fixed Amount" },
];

/**
 * The old compat Form caught a server action that threw (a dropped connection) and showed the
 * error. The native forms here keep that: the error reaches the user as a toast.
 */
export function withSubmitErrorToast(
  handler: (event: React.FormEvent<HTMLFormElement>) => Promise<void>,
): (event: React.FormEvent<HTMLFormElement>) => void {
  return (event) => {
    event.preventDefault();
    handler(event).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : "An unexpected error occurred");
    });
  };
}

export const NOTE_MAX_LENGTH = 2000;

export const toNumber = (value: unknown, fallback = 0): number => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : fallback
  }
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  if (value === null || value === undefined) {
    return fallback
  }
  return fallback
};

export const normalizeItem = (item: PrivateBookingItem): PrivateBookingItem => {
  const discountValue = item.discount_value === null || item.discount_value === undefined
    ? undefined
    : toNumber(item.discount_value);

  return {
    ...item,
    quantity: toNumber(item.quantity),
    unit_price: toNumber(item.unit_price),
    discount_value: discountValue,
    line_total: toNumber(item.line_total),
    display_order: item.display_order === null || item.display_order === undefined
      ? undefined
      : toNumber(item.display_order)
  };
};

export const normalizeBooking = (booking: PrivateBookingWithDetails): PrivateBookingWithDetails => {
  const guestCount = booking.guest_count === null || booking.guest_count === undefined
    ? undefined
    : toNumber(booking.guest_count);

  const discountAmount = booking.discount_amount === null || booking.discount_amount === undefined
    ? undefined
    : toNumber(booking.discount_amount);

  const calculatedTotal = booking.calculated_total === null || booking.calculated_total === undefined
    ? undefined
    : toNumber(booking.calculated_total);

  return {
    ...booking,
    guest_count: guestCount,
    deposit_amount: toNumber(booking.deposit_amount),
    total_amount: toNumber(booking.total_amount),
    discount_amount: discountAmount,
    calculated_total: calculatedTotal,
    end_time_next_day: booking.end_time_next_day ?? false,
    items: booking.items
      ?.map(normalizeItem)
      ?.sort((a, b) => {
        const orderA = a.display_order ?? 0;
        const orderB = b.display_order ?? 0;
        if (orderA === orderB) {
          return (a.created_at || '').localeCompare(b.created_at || '');
        }
        return orderA - orderB;
      }),
    audit_trail: booking.audit_trail ?? [],
  };
};

export const formatMoney = (value: unknown): string => formatCurrency(toNumber(value));

export const formatEndTime = (booking: PrivateBookingWithDetails): string => {
  if (!booking.end_time) {
    return 'TBC';
  }

  const formatted = formatTime12Hour(booking.end_time);
  return booking.end_time_next_day ? `${formatted} (+1 day)` : formatted;
};

// Pulls the first number out of a stored rate such as "£1,250.00" or "50/hr"; "" when there is none.
export const sanitizeMoneyString = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  const normalised = String(value).trim().replace(/,/g, "");
  const match = normalised.match(/-?\d+(?:\.\d+)?/);
  return match ? match[0] : "";
};
