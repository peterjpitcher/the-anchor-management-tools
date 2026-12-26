import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: vi.fn(),
}))

vi.mock('@/lib/microsoft-graph', () => ({
  isGraphConfigured: vi.fn(() => true),
  sendInvoiceEmail: vi.fn(),
}))

vi.mock('@/lib/errors', () => ({
  getErrorMessage: vi.fn((e: unknown) => (e instanceof Error ? e.message : String(e))),
}))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/app/actions/audit'
import { sendInvoiceEmail, isGraphConfigured } from '@/lib/microsoft-graph'
import {
  generatePrivateBookingInvoice,
  previewPrivateBookingInvoice,
  retryPrivateBookingInvoiceEmail,
} from '@/app/actions/privateBookingInvoice'

const mockedCreateClient = createClient as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedSendInvoiceEmail = sendInvoiceEmail as unknown as Mock
const mockedIsGraphConfigured = isGraphConfigured as unknown as Mock
const mockedLogAuditEvent = logAuditEvent as unknown as Mock

const BOOKING_ID = '11111111-1111-1111-1111-111111111111'
const INVOICE_ID = '22222222-2222-2222-2222-222222222222'
const CUSTOMER_ID = '33333333-3333-3333-3333-333333333333'
const VENDOR_ID = '44444444-4444-4444-4444-444444444444'
const USER_ID = '55555555-5555-5555-5555-555555555555'

function buildBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: BOOKING_ID,
    status: 'confirmed',
    customer_id: CUSTOMER_ID,
    customer_full_name: 'Test Customer',
    contact_email: 'test@example.com',
    contact_phone: '+447700900000',
    event_date: '2026-10-15',
    event_type: 'Birthday',
    balance_due_date: '2026-10-01',
    deposit_amount: 250,
    deposit_paid_date: '2026-08-12T14:37:43.188Z',
    deposit_payment_method: 'cash',
    deposit_waived: false,
    discount_type: null,
    discount_amount: 0,
    date_tbd: false,
    cancelled_at: null,
    invoice_id: null,
    invoice_sent_at: null,
    invoice_deposit_treatment: null,
    items: [
      {
        id: 'item-1',
        item_type: 'space',
        description: 'The Dining Room',
        quantity: 4,
        unit_price: 200,
        discount_type: null,
        discount_value: 0,
        vat_rate: 20,
        line_total: 800,
        display_order: 0,
        created_at: '2026-08-01T00:00:00Z',
      },
      {
        id: 'item-2',
        item_type: 'catering',
        description: 'Finger Buffet',
        quantity: 10,
        unit_price: 15,
        discount_type: null,
        discount_value: 0,
        vat_rate: 20,
        line_total: 150,
        display_order: 1,
        created_at: '2026-08-01T00:00:00Z',
      },
    ],
    payments: [],
    ...overrides,
  }
}

function buildInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: INVOICE_ID,
    invoice_number: 'INV-003WD',
    status: 'draft',
    total_amount: 1140,
    paid_amount: 0,
    due_date: '2026-10-01',
    reference: 'Test Customer Birthday, 15 October 2026',
    vendor: { id: VENDOR_ID, name: 'Test Customer' },
    line_items: [],
    payments: [],
    ...overrides,
  }
}

/**
 * A chainable Supabase stub. Every builder method returns `this`, and the
 * terminal awaits resolve from a per-table script, so a test only has to say
 * what each table should return rather than model the query shape.
 */
function makeAdminClient(config: {
  roles?: Array<{ role_name: string }>
  booking?: Record<string, unknown> | null
  /**
   * The customer's existing billing record. Left out, they have one, so a test
   * about something else is not also a test of the first-invoice question.
   * Pass `null` for a customer who has never been invoiced.
   */
  vendorLookup?: { id: string } | null
  vendorInsert?: { id: string } | null
  invoice?: Record<string, unknown> | null
  rpcResult?: unknown
  rpcError?: { message: string } | null
  /**
   * A write the database refuses, matched by table, operation and the columns
   * written. It resolves to `{ error }`, as supabase-js does, rather than throwing.
   */
  failWrite?: { table: string; op: 'insert' | 'update'; column: string }
}) {
  const updates: Array<{ table: string; values: Record<string, unknown> }> = []
  const inserts: Array<{ table: string; values: unknown }> = []
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = []

  const builder = (table: string) => {
    const state: { op: string; values?: Record<string, unknown> } = { op: 'select' }
    const chain: Record<string, unknown> = {}
    const passthrough = ['select', 'eq', 'is', 'not', 'order', 'limit']
    for (const method of passthrough) {
      chain[method] = vi.fn(() => chain)
    }
    chain.update = vi.fn((values: Record<string, unknown>) => {
      state.op = 'update'
      state.values = values
      updates.push({ table, values })
      return chain
    })
    chain.insert = vi.fn((values: unknown) => {
      state.op = 'insert'
      state.values = values as Record<string, unknown>
      inserts.push({ table, values })
      return chain
    })

    const resolve = () => {
      const failing = config.failWrite
      if (
        failing &&
        failing.table === table &&
        failing.op === state.op &&
        state.values &&
        failing.column in state.values
      ) {
        return { data: null, error: { message: 'write refused', code: '42501' } }
      }
      if (state.op === 'update') return { data: null, error: null }
      if (state.op === 'insert') {
        if (table === 'invoice_vendors') {
          return { data: config.vendorInsert ?? { id: VENDOR_ID }, error: null }
        }
        return { data: null, error: null }
      }
      if (table === 'private_bookings') return { data: config.booking ?? null, error: null }
      if (table === 'invoice_vendors') {
        return {
          data: 'vendorLookup' in config ? config.vendorLookup ?? null : { id: VENDOR_ID },
          error: null,
        }
      }
      if (table === 'invoices') return { data: config.invoice ?? null, error: null }
      return { data: null, error: null }
    }

    chain.maybeSingle = vi.fn(async () => resolve())
    chain.single = vi.fn(async () => resolve())
    // Support `await db.from(...).update(...).eq(...)` with no terminal call.
    ;(chain as { then?: unknown }).then = (onFulfilled: (v: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onFulfilled)

    return chain
  }

  return {
    from: vi.fn((table: string) => builder(table)),
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args })
      if (fn === 'get_user_roles') {
        return { data: config.roles ?? [{ role_name: 'super_admin' }], error: null }
      }
      if (fn === 'create_private_booking_invoice_atomic') {
        if (config.rpcError) return { data: null, error: config.rpcError }
        return {
          data: config.rpcResult ?? { created: true, invoice: buildInvoice() },
          error: null,
        }
      }
      return { data: null, error: null }
    }),
    __updates: updates,
    __inserts: inserts,
    __rpcCalls: rpcCalls,
  }
}

function setAuthedUser(userId: string | null) {
  mockedCreateClient.mockResolvedValue({
    auth: { getUser: vi.fn(async () => ({ data: { user: userId ? { id: userId } : null } })) },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  setAuthedUser(USER_ID)
  mockedIsGraphConfigured.mockReturnValue(true)
  mockedSendInvoiceEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
})

describe('generatePrivateBookingInvoice', () => {
  describe('authorisation', () => {
    it('refuses a signed-out caller', async () => {
      setAuthedUser(null)
      mockedCreateAdminClient.mockReturnValue(makeAdminClient({}))

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })
      expect(result.error).toBe('Unauthorized')
    })

    it('refuses a manager', async () => {
      // Managers already hold invoices.create and private_bookings.edit, so a
      // permission-row check would let them through. Only the explicit role
      // check keeps this super_admin only.
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ roles: [{ role_name: 'manager' }], booking: buildBooking() }),
      )

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })
      expect(result.error).toContain('super admins')
      expect(result.invoiceId).toBeUndefined()
    })

    it('allows a super_admin', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })
      expect(result.error).toBeUndefined()
      expect(result.invoiceNumber).toBe('INV-003WD')
    })
  })

  describe('guards', () => {
    it('refuses a booking with no email', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking({ contact_email: null }) }),
      )

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })
      expect(result.error).toContain('email address')
    })

    it('refuses an unknown deposit treatment', async () => {
      mockedCreateAdminClient.mockReturnValue(makeAdminClient({ booking: buildBooking() }))

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'whatever' as never,
      })
      expect(result.error).toBeTruthy()
    })

    it('refuses when the booking changed since the dialog opened', async () => {
      // The preview is only meaningful if it still describes the booking. A
      // stale confirmation could otherwise send different figures than the
      // operator approved.
      mockedCreateAdminClient.mockReturnValue(makeAdminClient({ booking: buildBooking() }))

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
        sourceHash: 'a-hash-from-a-different-version',
      })
      expect(result.error).toContain('changed while the invoice was on screen')
    })
  })

  describe('invoice numbers from the new app (SW-20)', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    })

    function switchOn(respond: () => Promise<Response>) {
      vi.stubEnv('HANDOVER_INVOICE_NUMBERS', 'true')
      vi.stubEnv('HANDOVER_NEW_APP_URL', 'https://new.example.com')
      vi.stubEnv('HANDOVER_NEW_APP_KEY', 'test-key')
      vi.stubGlobal('fetch', vi.fn(respond))
      const admin = makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() })
      mockedCreateAdminClient.mockReturnValue(admin)
      return admin
    }

    it('raises no invoice and says why when the new app cannot give a number', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const admin = switchOn(() => Promise.reject(new Error('down')))

      const result = await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })

      expect(result.error).toContain('No invoice was raised')
      expect(result.error).toContain('could not be reached')
      expect(admin.__rpcCalls.filter(c => c.fn.includes('invoice'))).toEqual([])
      expect(mockedSendInvoiceEmail).not.toHaveBeenCalled()
    })

    it('creates the invoice under the number it was given', async () => {
      const admin = switchOn(async () => Response.json({ data: { invoiceNumber: 'INV-0NEW1' } }))

      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })

      const call = admin.__rpcCalls.find(c => c.fn === 'handover_create_private_booking_invoice')
      expect(call?.args.p_invoice_number).toBe('INV-0NEW1')
      expect(admin.__rpcCalls.find(c => c.fn === 'create_private_booking_invoice_atomic')).toBeUndefined()
    })
  })

  describe('the database call', () => {
    it('passes the mapped lines, totals and dates through', async () => {
      const admin = makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() })
      mockedCreateAdminClient.mockReturnValue(admin)

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'deducted',
        reference: 'PO-12345',
      })

      const call = admin.__rpcCalls.find(c => c.fn === 'create_private_booking_invoice_atomic')
      expect(call).toBeDefined()
      expect(call?.args.p_deposit_treatment).toBe('deducted')
      expect(call?.args.p_reference).toBe('PO-12345')
      expect(call?.args.p_booking_id).toBe(BOOKING_ID)
      expect((call?.args.p_totals as Record<string, unknown>).total_amount).toBe(1140)
      expect((call?.args.p_totals as Record<string, unknown>).vendor_id).toBe(VENDOR_ID)
      expect((call?.args.p_line_items as unknown[]).length).toBe(2)
    })

    it('never sets a due date in the past', async () => {
      // 15 of 19 live priced bookings already have a balance_due_date behind
      // them. Using it directly would issue invoices that are overdue on
      // arrival and trigger a chase email the same day.
      const admin = makeAdminClient({
        booking: buildBooking({ balance_due_date: '2020-01-01' }),
        invoice: buildInvoice(),
      })
      mockedCreateAdminClient.mockReturnValue(admin)

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      const call = admin.__rpcCalls.find(c => c.fn === 'create_private_booking_invoice_atomic')
      expect(call?.args.p_due_date).toBe(call?.args.p_invoice_date)
    })

    it('falls back to a generated reference when none is given', async () => {
      const admin = makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() })
      mockedCreateAdminClient.mockReturnValue(admin)

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
        reference: '   ',
      })

      const call = admin.__rpcCalls.find(c => c.fn === 'create_private_booking_invoice_atomic')
      expect(call?.args.p_reference).toContain('Test Customer')
      expect(call?.args.p_reference).toContain('Birthday')
    })

    it('turns a database error code into something a person can act on', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({
          booking: buildBooking(),
          rpcError: { message: 'booking_payments_exceed_invoice_total: paid 300 exceeds total 200' },
        }),
      )

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'deducted',
      })
      expect(result.error).toContain('owed a refund')
      expect(result.error).not.toContain('booking_payments_exceed_invoice_total')
    })
  })

  describe('delivery', () => {
    it('records sent_at rather than overwriting status', async () => {
      // status carries payment state too, so an invoice born partially_paid
      // would lose that if delivery were recorded there.
      const admin = makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() })
      mockedCreateAdminClient.mockReturnValue(admin)

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      const deliveryStamp = admin.__updates.find(
        u => u.table === 'invoices' && 'sent_at' in u.values,
      )
      expect(deliveryStamp).toBeDefined()
      expect(deliveryStamp?.values.sent_to).toBe('test@example.com')
      expect(deliveryStamp?.values.status).toBeUndefined()
    })

    it('mirrors the booking timestamp so the booking screen can show it', async () => {
      const admin = makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() })
      mockedCreateAdminClient.mockReturnValue(admin)

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      expect(
        admin.__updates.some(u => u.table === 'private_bookings' && 'invoice_sent_at' in u.values),
      ).toBe(true)
    })

    it('reports the invoice as created but unsent when the email fails', async () => {
      mockedSendInvoiceEmail.mockResolvedValue({ success: false, error: 'Graph refused' })
      const admin = makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() })
      mockedCreateAdminClient.mockReturnValue(admin)

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      expect(result.error).toBeUndefined()
      expect(result.sent).toBe(false)
      expect(result.warning).toContain('Graph refused')
      // Nothing reached the customer, so no delivery may be recorded.
      expect(admin.__updates.some(u => 'sent_at' in u.values)).toBe(false)
    })

    it('does not send when email is not configured', async () => {
      mockedIsGraphConfigured.mockReturnValue(false)
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })
      expect(result.sent).toBe(false)
      expect(mockedSendInvoiceEmail).not.toHaveBeenCalled()
    })

    it('signs off as Orange Jelly Limited and names the venue only to describe the booking', async () => {
      // Owner decision 2026-08-28: every invoice goes out from the official
      // business name and nothing else. This was considered and rejected as a
      // per-booking variant, so the test exists to stop a well-meaning revert.
      //
      // The sender itself is set in `invoice-sender.ts` and tested there. What
      // is pinned here is the wording approved on 4 October 2026: the customer
      // booked a party at the pub and has only ever dealt with The Anchor, so
      // the subject and opening line name the booking, and the sign-off is
      // still Orange Jelly.
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      const [, , subject, body] = mockedSendInvoiceEmail.mock.calls[0]
      expect(subject).toBe('Invoice INV-003WD for your booking at The Anchor on Thursday 15 October')
      expect(body).toContain('Thanks again for booking with us at The Anchor. Your invoice for Thursday 15 October 2026 is attached.')
      expect(subject).not.toMatch(/from The Anchor/i)
      expect(body).not.toMatch(/from The Anchor/i)
      // The sign-off is the last thing in the body, and it is the legal entity.
      expect(String(body).endsWith('Many thanks,\nPeter Pitcher\nOrange Jelly Limited\n07990 587315')).toBe(true)
    })

    it('greets the customer by first name, never by full name or a placeholder', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )
      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })
      // Only a full name on the booking: the first name is taken out of it.
      expect(String(mockedSendInvoiceEmail.mock.calls[0][3]).startsWith('Hi Test,\n\n')).toBe(true)

      mockedSendInvoiceEmail.mockClear()
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({
          booking: buildBooking({ customer_first_name: 'Priya', customer_full_name: 'Priya Example' }),
          invoice: buildInvoice(),
        }),
      )
      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })
      expect(String(mockedSendInvoiceEmail.mock.calls[0][3]).startsWith('Hi Priya,\n\n')).toBe(true)

      mockedSendInvoiceEmail.mockClear()
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({
          booking: buildBooking({ customer_full_name: null, customer_name: '' }),
          invoice: buildInvoice(),
        }),
      )
      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })
      const fallback = String(mockedSendInvoiceEmail.mock.calls[0][3])
      expect(fallback.startsWith('Hi there,\n\n')).toBe(true)
      expect(fallback).not.toContain('Hi Customer')
    })

    it('says the deposit is held separately when that was the treatment chosen', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )

      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })

      const body = String(mockedSendInvoiceEmail.mock.calls[0][3])
      expect(body).toContain(
        'Your booking and damage deposit of £250.00 received on Wednesday 12 August 2026 is held separately and will be refunded within 48 hours after your event, less any documented deductions. It is not part of the amounts above.',
      )
      expect(body).not.toContain('has been applied to this invoice')
      // Nothing has come off this invoice, so the balance is the whole of it.
      expect(body).toContain('Balance due: £1,140.00\nDue date: Thursday 1 October 2026')
    })

    it('says the deposit was applied when it was deducted, and shows it as a payment received', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({
          booking: buildBooking(),
          invoice: buildInvoice({ paid_amount: 250, status: 'partially_paid' }),
        }),
      )

      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'deducted' })

      const body = String(mockedSendInvoiceEmail.mock.calls[0][3])
      expect(body).toContain('Your deposit of £250.00 received on Wednesday 12 August 2026 has been applied to this invoice.')
      expect(body).not.toContain('held separately')
      expect(body).toContain('Invoice total: £1,140.00\nPayments received: £250.00\nBalance due: £890.00')
    })

    it('says nothing about a deposit that was waived', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({
          booking: buildBooking({ deposit_waived: true, deposit_paid_date: null }),
          invoice: buildInvoice(),
        }),
      )

      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })

      const body = String(mockedSendInvoiceEmail.mock.calls[0][3])
      expect(body).not.toMatch(/deposit/i)
    })

    it('dates the deposit on the London calendar, not the UTC one', async () => {
      // 23:30 UTC on 12 August is 00:30 on 13 August in London. deposit_paid_date is a
      // timestamp, and reading its first ten characters would print the day before.
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({
          booking: buildBooking({ deposit_paid_date: '2026-08-12T23:30:00.000Z' }),
          invoice: buildInvoice(),
        }),
      )

      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })

      expect(String(mockedSendInvoiceEmail.mock.calls[0][3])).toContain('received on Thursday 13 August 2026')
    })

    it('renders nothing broken, and no banned dash, in the email it sends', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )

      await generatePrivateBookingInvoice({ bookingId: BOOKING_ID, depositTreatment: 'held_separately' })

      const [, , subject, body] = mockedSendInvoiceEmail.mock.calls[0]
      for (const text of [String(subject), String(body)]) {
        expect(text).not.toMatch(/undefined|NaN|Invalid Date|[{}]/)
        expect(text.includes(String.fromCharCode(0x2013))).toBe(false)
        expect(text.includes(String.fromCharCode(0x2014))).toBe(false)
      }
    })

    it('passes the deposit statement to the PDF when it is held separately', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      const options = mockedSendInvoiceEmail.mock.calls[0][6]
      expect(options.deposit).toMatchObject({ amount: 250, treatment: 'held_separately' })
    })

    it('sends no deposit statement when the deposit was waived', async () => {
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({
          booking: buildBooking({ deposit_waived: true }),
          invoice: buildInvoice(),
        }),
      )

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      expect(mockedSendInvoiceEmail.mock.calls[0][6].deposit).toBeUndefined()
    })
  })

  describe('the billing record and the PayPal question', () => {
    const vendorInsert = (admin: ReturnType<typeof makeAdminClient>) =>
      admin.__inserts.find(i => i.table === 'invoice_vendors')?.values as
        | Record<string, unknown>
        | undefined

    it('creates the billing record with online payment on when the answer is yes', async () => {
      // The email's "pay online" link is decided from the vendor row, and the
      // invoice is loaded for sending after this insert. The answer has to be
      // on the row at creation or the first invoice goes out without a link.
      const admin = makeAdminClient({
        booking: buildBooking(),
        vendorLookup: null,
        invoice: buildInvoice(),
      })
      mockedCreateAdminClient.mockReturnValue(admin)

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
        paypalPaymentsEnabled: true,
      })

      expect(result.error).toBeUndefined()
      expect(vendorInsert(admin)).toMatchObject({
        customer_id: CUSTOMER_ID,
        paypal_payments_enabled: true,
      })
    })

    it('creates it with online payment off when the answer is no', async () => {
      const admin = makeAdminClient({
        booking: buildBooking(),
        vendorLookup: null,
        invoice: buildInvoice(),
      })
      mockedCreateAdminClient.mockReturnValue(admin)

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
        paypalPaymentsEnabled: false,
      })

      expect(vendorInsert(admin)).toMatchObject({ paypal_payments_enabled: false })
    })

    it('refuses a first invoice with no answer, and creates nothing', async () => {
      // Defaulting to off is the bug this replaces: every first invoice went
      // out with no link and nobody had chosen that. No answer means no send.
      const admin = makeAdminClient({
        booking: buildBooking(),
        vendorLookup: null,
        invoice: buildInvoice(),
      })
      mockedCreateAdminClient.mockReturnValue(admin)

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      expect(result.error).toContain('card or PayPal')
      expect(result.blocked).toBe(true)
      expect(vendorInsert(admin)).toBeUndefined()
      expect(
        admin.__rpcCalls.some(c => c.fn === 'create_private_booking_invoice_atomic'),
      ).toBe(false)
      expect(mockedSendInvoiceEmail).not.toHaveBeenCalled()
    })

    it('asks for a booking with no customer record too', async () => {
      // No customer_id means no lookup key, so a fresh row is always created.
      const admin = makeAdminClient({
        booking: buildBooking({ customer_id: null }),
        invoice: buildInvoice(),
      })
      mockedCreateAdminClient.mockReturnValue(admin)

      const refused = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })
      expect(refused.error).toContain('card or PayPal')

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
        paypalPaymentsEnabled: true,
      })
      expect(vendorInsert(admin)).toMatchObject({
        customer_id: null,
        paypal_payments_enabled: true,
      })
    })

    it('leaves an existing billing record setting alone', async () => {
      // That setting covers every invoice the customer has, and is managed on
      // the vendor screen. A booking invoice must not flip it either way.
      const admin = makeAdminClient({
        booking: buildBooking(),
        vendorLookup: { id: VENDOR_ID },
        invoice: buildInvoice(),
      })
      mockedCreateAdminClient.mockReturnValue(admin)

      const result = await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
        paypalPaymentsEnabled: true,
      })

      expect(result.error).toBeUndefined()
      expect(vendorInsert(admin)).toBeUndefined()
      const vendorUpdates = admin.__updates.filter(u => u.table === 'invoice_vendors')
      expect(vendorUpdates).toHaveLength(1)
      expect(vendorUpdates[0].values).not.toHaveProperty('paypal_payments_enabled')
    })

    it('records the answer in the audit log only when it was asked', async () => {
      const first = makeAdminClient({
        booking: buildBooking(),
        vendorLookup: null,
        invoice: buildInvoice(),
      })
      mockedCreateAdminClient.mockReturnValue(first)
      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
        paypalPaymentsEnabled: true,
      })
      expect(mockedLogAuditEvent.mock.calls[0][0].new_values).toMatchObject({
        billing_record_created: true,
        paypal_payments_enabled: true,
      })

      mockedLogAuditEvent.mockClear()
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )
      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })
      const repeat = mockedLogAuditEvent.mock.calls[0][0].new_values
      expect(repeat.billing_record_created).toBe(false)
      expect(repeat).not.toHaveProperty('paypal_payments_enabled')
    })
  })

  describe('auditing', () => {
    it('records a failed send as a failure, not a success', async () => {
      mockedSendInvoiceEmail.mockResolvedValue({ success: false, error: 'nope' })
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
      )

      await generatePrivateBookingInvoice({
        bookingId: BOOKING_ID,
        depositTreatment: 'held_separately',
      })

      const entry = mockedLogAuditEvent.mock.calls[0][0]
      expect(entry.operation_status).toBe('failure')
      expect(entry.resource_type).toBe('private_booking_invoice')
      expect(entry.new_values.email_error).toBe('nope')
    })
  })
})

describe('previewPrivateBookingInvoice', () => {
  it('prices both deposit outcomes so the choice can be made on screen', async () => {
    mockedCreateAdminClient.mockReturnValue(makeAdminClient({ booking: buildBooking() }))

    const result = await previewPrivateBookingInvoice(BOOKING_ID)
    expect(result.error).toBeUndefined()
    expect(result.preview?.invoiceTotal).toBe(1140)
    expect(result.preview?.balanceHoldingDeposit).toBe(1140)
    expect(result.preview?.balanceDeductingDeposit).toBe(890)
    expect(result.preview?.deposit).toMatchObject({ amount: 250, method: 'cash' })
  })

  it('flags when applying the deposit would overpay the invoice', async () => {
    // Three live bookings have a deposit larger than the event total. Netting
    // it off there would demand a negative amount.
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({
        booking: buildBooking({
          deposit_amount: 2000,
          items: [
            {
              id: 'item-1',
              item_type: 'catering',
              description: 'Small buffet',
              quantity: 1,
              unit_price: 100,
              discount_type: null,
              discount_value: 0,
              vat_rate: 20,
              line_total: 100,
              display_order: 0,
              created_at: '2026-08-01T00:00:00Z',
            },
          ],
        }),
      }),
    )

    const result = await previewPrivateBookingInvoice(BOOKING_ID)
    expect(result.preview?.depositWouldOverpay).toBe(true)
    expect(result.preview?.balanceDeductingDeposit).toBe(0)
  })

  it('subtracts payments already received', async () => {
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({
        booking: buildBooking({ payments: [{ id: 'p1', amount: 400, method: 'cash' }] }),
      }),
    )

    const result = await previewPrivateBookingInvoice(BOOKING_ID)
    expect(result.preview?.paymentsReceived).toBe(400)
    expect(result.preview?.balanceHoldingDeposit).toBe(740)
  })

  it('refuses a manager', async () => {
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({ roles: [{ role_name: 'staff' }], booking: buildBooking() }),
    )
    const result = await previewPrivateBookingInvoice(BOOKING_ID)
    expect(result.error).toContain('super admins')
  })

  it.each([
    ['a customer with no billing record', { vendorLookup: null }, {}, true],
    ['a customer who already has one', { vendorLookup: { id: VENDOR_ID } }, {}, false],
    ['a booking with no customer record', {}, { customer_id: null }, true],
  ] as const)(
    'tells the dialog whether to ask the PayPal question for %s',
    async (_label, lookup, bookingOverrides, expected) => {
      // The dialog asks exactly when the send will create the billing record,
      // so the preview and the send have to reach the same answer.
      mockedCreateAdminClient.mockReturnValue(
        makeAdminClient({ booking: buildBooking(bookingOverrides), ...lookup }),
      )

      const result = await previewPrivateBookingInvoice(BOOKING_ID)
      expect(result.error).toBeUndefined()
      expect(result.preview?.createsBillingRecord).toBe(expected)
    },
  )
})

describe('retryPrivateBookingInvoiceEmail', () => {
  it('sends without creating anything', async () => {
    const admin = makeAdminClient({
      booking: buildBooking({ invoice_id: INVOICE_ID, invoice_deposit_treatment: 'deducted' }),
      invoice: buildInvoice(),
    })
    mockedCreateAdminClient.mockReturnValue(admin)

    const result = await retryPrivateBookingInvoiceEmail(BOOKING_ID)

    expect(result.error).toBeUndefined()
    expect(
      admin.__rpcCalls.some(c => c.fn === 'create_private_booking_invoice_atomic'),
    ).toBe(false)
    expect(mockedSendInvoiceEmail).toHaveBeenCalledTimes(1)
  })

  it('refuses when the booking has no invoice', async () => {
    mockedCreateAdminClient.mockReturnValue(makeAdminClient({ booking: buildBooking() }))
    const result = await retryPrivateBookingInvoiceEmail(BOOKING_ID)
    expect(result.error).toContain('no invoice')
  })

  it('reuses the treatment recorded when the invoice was raised', async () => {
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({
        booking: buildBooking({ invoice_id: INVOICE_ID, invoice_deposit_treatment: 'deducted' }),
        invoice: buildInvoice(),
      }),
    )

    await retryPrivateBookingInvoiceEmail(BOOKING_ID)
    expect(mockedSendInvoiceEmail.mock.calls[0][6].deposit.treatment).toBe('deducted')
  })
})

describe('an invoice that was emailed but whose record did not save', () => {
  const SENT_BUT_NOT_RECORDED =
    'The invoice was emailed, but the app could not record that it was sent, so it may still show as draft or unsent. Do not send it again: the customer already has it.'

  // Each write made after a successful send. Any one of them failing must not
  // turn into an error, or staff would send the invoice a second time.
  const sites = [
    { name: 'the email log', failWrite: { table: 'invoice_email_logs', op: 'insert', column: 'sent_to' } },
    { name: "the invoice's sent stamp", failWrite: { table: 'invoices', op: 'update', column: 'sent_at' } },
    { name: 'the draft to sent move', failWrite: { table: 'invoices', op: 'update', column: 'status' } },
    { name: "the booking's sent stamp", failWrite: { table: 'private_bookings', op: 'update', column: 'invoice_sent_at' } },
  ] as const

  it.each(sites)('generate reports success with a warning when $name fails', async ({ failWrite }) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({ booking: buildBooking(), invoice: buildInvoice(), failWrite }),
    )

    const result = await generatePrivateBookingInvoice({
      bookingId: BOOKING_ID,
      depositTreatment: 'held_separately',
    })

    expect(result.error).toBeUndefined()
    expect(result.sent).toBe(true)
    expect(result.warning).toBe(SENT_BUT_NOT_RECORDED)
    expect(mockedSendInvoiceEmail).toHaveBeenCalledTimes(1)
    // settleWrite reported it at error level.
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`[${failWrite.table}]`),
      expect.objectContaining({ code: '42501' }),
    )
    errorSpy.mockRestore()
  })

  it.each(sites)('retry reports success with a warning when $name fails', async ({ failWrite }) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({
        booking: buildBooking({ invoice_id: INVOICE_ID, invoice_deposit_treatment: 'held_separately' }),
        invoice: buildInvoice(),
        failWrite,
      }),
    )

    const result = await retryPrivateBookingInvoiceEmail(BOOKING_ID)

    expect(result.error).toBeUndefined()
    expect(result.sent).toBe(true)
    expect(result.warning).toBe(SENT_BUT_NOT_RECORDED)
    errorSpy.mockRestore()
  })

  it('carries no warning when every record saves', async () => {
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({ booking: buildBooking(), invoice: buildInvoice() }),
    )
    const generated = await generatePrivateBookingInvoice({
      bookingId: BOOKING_ID,
      depositTreatment: 'held_separately',
    })
    expect(generated).toEqual({
      invoiceId: INVOICE_ID,
      invoiceNumber: 'INV-003WD',
      sent: true,
      warning: undefined,
    })

    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({
        booking: buildBooking({ invoice_id: INVOICE_ID, invoice_deposit_treatment: 'held_separately' }),
        invoice: buildInvoice(),
      }),
    )
    expect(await retryPrivateBookingInvoiceEmail(BOOKING_ID)).toEqual({ sent: true })
  })

  it('keeps the send error, not the record warning, when the email itself failed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockedSendInvoiceEmail.mockResolvedValue({ success: false, error: 'Mailbox refused the message' })
    mockedCreateAdminClient.mockReturnValue(
      makeAdminClient({
        booking: buildBooking(),
        invoice: buildInvoice(),
        failWrite: { table: 'invoice_email_logs', op: 'insert', column: 'sent_to' },
      }),
    )

    const result = await generatePrivateBookingInvoice({
      bookingId: BOOKING_ID,
      depositTreatment: 'held_separately',
    })

    expect(result.sent).toBe(false)
    expect(result.warning).toBe('Mailbox refused the message')
    errorSpy.mockRestore()
  })
})
