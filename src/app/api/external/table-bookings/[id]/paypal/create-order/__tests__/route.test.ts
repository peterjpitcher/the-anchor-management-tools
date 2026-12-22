import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { withApiAuth } from '@/lib/api/auth';

// --- Module mocks ---

vi.mock('@/lib/api/auth', () => ({
  withApiAuth: vi.fn(
    (
      handler: (req: Request, apiKey: unknown) => Promise<Response>,
      _permissions: string[],
      request: Request,
    ) => handler(request, { id: 'test-key-id', name: 'Test Key', permissions: ['payments:capture'], rate_limit: 100, is_active: true }),
  ),
}));

const mockSelect = vi.fn();
const mockEq = vi.fn();
const mockSingle = vi.fn();
const mockUpdate = vi.fn();
const mockUpdateEq = vi.fn();

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: mockSelect,
      update: mockUpdate,
    })),
  })),
}));

// Updated: route now uses createInlinePayPalOrder instead of createSimplePayPalOrder
// Hoisted, unlike the mocks above: the factory below reads these two while the route is being
// imported at the top of the file, before an ordinary const here would exist.
const { mockCreateSimplePayPalOrder, mockGetPayPalOrder } = vi.hoisted(() => ({
  mockCreateSimplePayPalOrder: vi.fn(),
  mockGetPayPalOrder: vi.fn(),
}));

vi.mock('@/lib/paypal', () => ({
  createInlinePayPalOrder: mockCreateSimplePayPalOrder,
  getPayPalOrder: mockGetPayPalOrder,
  isPayPalOrderNotFoundError: () => false,
}));

const { mockLoadPayer } = vi.hoisted(() => ({ mockLoadPayer: vi.fn() }));

vi.mock('@/lib/payments/paypal-payer-prefill', () => ({
  loadPayPalPayerPrefill: mockLoadPayer,
}));

const { mockAlertMoney, mockLoggerError } = vi.hoisted(() => ({
  mockAlertMoney: vi.fn(),
  mockLoggerError: vi.fn(),
}));

vi.mock('@/lib/money-alerts', () => ({ alertMoneyNeedsAPerson: mockAlertMoney }));
vi.mock('@/lib/logger', () => ({ logger: { error: mockLoggerError, warn: vi.fn(), info: vi.fn() } }));

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

// Imported once, after the mocks. The route's imports reach the table-booking SMS and email code
// (some 80 modules, plus the Twilio, Resend and Microsoft Graph clients): about half a second to
// load, and far longer in a busy full run. Loading it inside each test after vi.resetModules()
// charged that to the first test's 5 second budget. These tests never run that code and nothing
// they do run keeps state between tests, so one load is enough.
import { POST } from '../route';

// Helper to build a fake booking row
function makeBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: 'booking-uuid-1',
    party_size: 4,
    status: 'pending_payment',
    payment_status: 'pending',
    hold_expires_at: '2099-01-01T12:00:00Z',
    paypal_deposit_order_id: null,
    deposit_amount: 40,
    deposit_amount_locked: null,
    deposit_waived: false,
    ...overrides,
  };
}

// Helper to mock a successful Supabase select chain
function mockBookingFetch(booking: ReturnType<typeof makeBooking> | null, dbError: unknown = null) {
  mockSingle.mockResolvedValueOnce({ data: booking, error: dbError });
  mockEq.mockReturnValue({ single: mockSingle });
  mockSelect.mockReturnValue({ eq: mockEq });
}

// Helper to mock a successful Supabase update chain
function mockUpdateSuccess() {
  mockUpdateEq.mockResolvedValueOnce({ error: null });
  mockUpdate.mockReturnValue({ eq: mockUpdateEq });
}

async function callRoute(id: string) {
  const req = new NextRequest(`http://localhost/api/external/table-bookings/${id}/paypal/create-order`, {
    method: 'POST',
  });
  return POST(req, { params: Promise.resolve({ id }) });
}

describe('POST /api/external/table-bookings/[id]/paypal/create-order', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a PayPal order for a valid booking requiring a deposit', async () => {
    const booking = makeBooking();
    mockBookingFetch(booking);
    mockUpdateSuccess();
    mockCreateSimplePayPalOrder.mockResolvedValueOnce({
      orderId: 'PAYPAL-ORDER-123',
      approveUrl: 'https://paypal.com/approve/123',
    });

    const res = await callRoute('booking-uuid-1');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.orderId).toBe('PAYPAL-ORDER-123');
    expect(withApiAuth).toHaveBeenCalledWith(expect.any(Function), ['payments:capture'], expect.any(Request));
    expect(mockCreateSimplePayPalOrder).toHaveBeenCalledOnce();
    expect(mockCreateSimplePayPalOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        // The amount is in the key, so a re-priced deposit gets a new PayPal order (D20).
        requestId: 'tb-deposit-booking-uuid-1-4000',
        amount: 40,
      }),
    );
  });

  it('passes the guest to PayPal so its pay screen is prefilled', async () => {
    const booking = makeBooking({ customer_id: 'customer-1', contact_email: 'booking@example.com' });
    mockBookingFetch(booking);
    mockUpdateSuccess();
    const payer = { firstName: 'Sam', lastName: 'Taylor', email: 'booking@example.com', mobileE164: '+447700900123' };
    mockLoadPayer.mockResolvedValueOnce(payer);
    mockCreateSimplePayPalOrder.mockResolvedValueOnce({ orderId: 'PAYPAL-ORDER-123' });

    const res = await callRoute('booking-uuid-1');

    expect(res.status).toBe(200);
    expect(mockLoadPayer).toHaveBeenCalledWith(expect.anything(), {
      customerId: 'customer-1',
      contactEmail: 'booking@example.com',
    });
    expect(mockCreateSimplePayPalOrder).toHaveBeenCalledWith(expect.objectContaining({ payer }));
  });

  it('returns existing orderId without calling PayPal if paypal_deposit_order_id already set and amount matches canonical (idempotent)', async () => {
    // makeBooking() default: party_size=4, deposit_amount=40 → canonical = 40.
    // Cached PayPal order also at £40.00 → reused without clear/recreate.
    const booking = makeBooking({ paypal_deposit_order_id: 'PAYPAL-EXISTING-456' });
    mockBookingFetch(booking);
    mockGetPayPalOrder.mockResolvedValueOnce({
      // Reused only while PayPal can still take payment on it.
      status: 'CREATED',
      purchase_units: [{ amount: { value: '40.00', currency_code: 'GBP' } }],
    });

    const res = await callRoute('booking-uuid-1');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.orderId).toBe('PAYPAL-EXISTING-456');
    expect(mockCreateSimplePayPalOrder).not.toHaveBeenCalled();
  });

  it('returns 409 if booking payment is already completed (paid)', async () => {
    const booking = makeBooking({ status: 'confirmed', payment_status: 'completed' });
    mockBookingFetch(booking);

    const res = await callRoute('booking-uuid-1');
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.error).toBeDefined();
    expect(mockCreateSimplePayPalOrder).not.toHaveBeenCalled();
  });

  it('returns 400 if booking does not require a deposit (not pending_payment)', async () => {
    const booking = makeBooking({ status: 'confirmed', payment_status: null });
    mockBookingFetch(booking);

    const res = await callRoute('booking-uuid-1');
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBeDefined();
    expect(mockCreateSimplePayPalOrder).not.toHaveBeenCalled();
  });

  it('returns 404 if booking not found', async () => {
    mockSingle.mockResolvedValueOnce({ data: null, error: null });
    mockEq.mockReturnValue({ single: mockSingle });
    mockSelect.mockReturnValue({ eq: mockEq });

    const res = await callRoute('non-existent-id');
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.error).toBeDefined();
  });

  it('returns 502 if PayPal API throws', async () => {
    const booking = makeBooking();
    mockBookingFetch(booking);
    mockCreateSimplePayPalOrder.mockRejectedValueOnce(new Error('PayPal network error'));

    const res = await callRoute('booking-uuid-1');
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.error).toBeDefined();
  });

  it('logs an error and tells the manager when PayPal refuses to make the order, and the website still reads the same 502', async () => {
    mockAlertMoney.mockResolvedValue({ sent: true, duplicate: false });
    const booking = makeBooking();
    mockBookingFetch(booking);
    mockCreateSimplePayPalOrder.mockRejectedValueOnce(Object.assign(new Error('PayPal 500 for payer someone@example.com'), { status: 500 }));

    const res = await callRoute('booking-uuid-1');
    const body = await res.json();

    // The answer the website handles is unchanged.
    expect(res.status).toBe(502);
    expect(body).toEqual({
      success: false,
      error: 'Failed to create PayPal order. Please try again.',
      code: 'PAYPAL_ORDER_FAILED',
    });
    expect(mockLoggerError).toHaveBeenCalledWith(
      'create-order: PayPal order creation failed',
      expect.objectContaining({ metadata: expect.objectContaining({ errorName: 'Error', statusCode: 500 }) }),
    );
    // The raw PayPal error can carry payer details, so it is never logged.
    expect(JSON.stringify(mockLoggerError.mock.calls)).not.toContain('someone@example.com');
    expect(mockAlertMoney).toHaveBeenCalledTimes(1);
    const alert = mockAlertMoney.mock.calls[0][1];
    expect(alert).toMatchObject({ domain: 'table_bookings', bookingId: 'booking-uuid-1', kind: 'paypal_create_order_failed', ttlHours: 24 });
    // Staff only, and nothing the guest typed: the provider's message is kept out of the email.
    expect(JSON.stringify(alert)).not.toContain('someone@example.com');
  });

  it('still answers 502 when the manager alert itself throws', async () => {
    mockAlertMoney.mockRejectedValue(new Error('alert store down'));
    mockBookingFetch(makeBooking());
    mockCreateSimplePayPalOrder.mockRejectedValueOnce(new Error('PayPal network error'));

    const res = await callRoute('booking-uuid-1');

    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('PAYPAL_ORDER_FAILED');
  });

  it('does not hold the guest\'s answer for an alert that hangs', async () => {
    vi.useFakeTimers();
    try {
      mockAlertMoney.mockReturnValue(new Promise(() => undefined));
      mockBookingFetch(makeBooking());
      mockCreateSimplePayPalOrder.mockRejectedValueOnce(new Error('PayPal network error'));

      const pending = callRoute('booking-uuid-1');
      await vi.advanceTimersByTimeAsync(4500);
      const res = await pending;

      expect(res.status).toBe(502);
      expect((await res.json()).code).toBe('PAYPAL_ORDER_FAILED');
      expect(mockLoggerError).toHaveBeenCalledWith(expect.stringContaining('took too long'), expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });
});
