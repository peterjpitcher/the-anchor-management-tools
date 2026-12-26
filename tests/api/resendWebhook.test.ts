import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

const verifyWebhook = vi.hoisted(() => vi.fn())

vi.mock('resend', () => ({
  Resend: vi.fn(function Resend() {
    return {
    webhooks: {
      verify: verifyWebhook,
    },
    }
  }),
}))

const createAdminClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient,
}))

describe('Resend webhook route', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    process.env.RESEND_WEBHOOK_SECRET = 'whsec_test'
    process.env.RESEND_API_KEY = 're_test'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('rejects unsigned webhook requests', async () => {
    const { POST } = await import('@/app/api/webhooks/resend/route')
    const response = await POST(new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      body: '{}',
    }))

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
    expect(verifyWebhook).not.toHaveBeenCalled()
  })

  it('acks when the webhook secret is missing to avoid provider retry storms', async () => {
    delete process.env.RESEND_WEBHOOK_SECRET

    const { POST } = await import('@/app/api/webhooks/resend/route')
    const response = await POST(new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'svix-id': 'msg_missing_secret',
        'svix-timestamp': '1780000000',
        'svix-signature': 'v1,test',
      },
      body: '{}',
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      success: true,
      ignored: true,
      reason: 'webhook_not_configured',
    })
    expect(verifyWebhook).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('updates message state and records suppressions for bounced emails', async () => {
    const messageSelectMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'email-message-1', status: 'sent', customer_id: 'customer-1' },
      error: null,
    })
    const messageSelectEq = vi.fn().mockReturnValue({ maybeSingle: messageSelectMaybeSingle })
    const messageSelect = vi.fn().mockReturnValue({ eq: messageSelectEq })
    const messageUpdateSelect = vi.fn().mockResolvedValue({ data: [{ id: 'email-message-1' }], error: null })
    const messageUpdateEq = vi.fn().mockReturnValue({ select: messageUpdateSelect })
    const messageUpdate = vi.fn().mockReturnValue({ eq: messageUpdateEq })
    const webhookLogInsert = vi.fn().mockResolvedValue({ error: null })
    const webhookLogFinishContains = vi.fn().mockResolvedValue({ error: null })
    const webhookLogFinishEq = vi.fn().mockReturnValue({ contains: webhookLogFinishContains })
    const webhookLogUpdate = vi.fn().mockReturnValue({ eq: webhookLogFinishEq })
    const suppressionUpsert = vi.fn().mockResolvedValue({ error: null })
    const customerSelectMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'customer-1', email: 'guest@example.com', email_delivery_failures: 1 },
      error: null,
    })
    const customerSelectEq = vi.fn().mockReturnValue({ maybeSingle: customerSelectMaybeSingle })
    const customerSelect = vi.fn().mockReturnValue({ eq: customerSelectEq })
    const customerUpdateEq = vi.fn().mockResolvedValue({ error: null })
    const customerUpdate = vi.fn().mockReturnValue({ eq: customerUpdateEq })

    createAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'webhook_logs') {
          return {
            insert: webhookLogInsert,
            update: webhookLogUpdate,
          }
        }
        if (table === 'email_messages') {
          return {
            select: messageSelect,
            update: messageUpdate,
          }
        }
        if (table === 'email_suppressions') {
          return { upsert: suppressionUpsert }
        }
        if (table === 'customers') {
          return {
            select: customerSelect,
            update: customerUpdate,
          }
        }
        if (table === 'business_contacts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
            }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
          }
        }
        if (table === 'marketing_do_not_contact') {
          return { upsert: vi.fn().mockResolvedValue({ error: null }), insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        if (table === 'email_webhook_unmatched') {
          return { insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    verifyWebhook.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-05-31T12:00:00.000Z',
      data: {
        email_id: 'email-1',
        to: ['guest@example.com'],
        bounce: { message: 'Mailbox unavailable', type: 'hard', subType: 'general' },
      },
    })

    const { POST } = await import('@/app/api/webhooks/resend/route')
    const response = await POST(new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'svix-id': 'msg_1',
        'svix-timestamp': '1780000000',
        'svix-signature': 'v1,test',
      },
      body: '{}',
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(messageUpdate).toHaveBeenCalledWith(expect.objectContaining({
      status: 'bounced',
      bounced_at: '2026-05-31T12:00:00.000Z',
      error: 'Mailbox unavailable',
    }))
    expect(messageSelectEq).toHaveBeenCalledWith('resend_message_id', 'email-1')
    expect(messageUpdateEq).toHaveBeenCalledWith('id', 'email-message-1')
    expect(customerSelectEq).toHaveBeenCalledWith('id', 'customer-1')
    expect(customerUpdateEq).toHaveBeenCalledWith('id', 'customer-1')
    expect(webhookLogInsert).toHaveBeenCalledWith(expect.objectContaining({
      webhook_type: 'resend',
      status: 'processing',
      params: expect.objectContaining({ svix_id: 'msg_1', email_id: 'email-1' }),
    }))
    expect(webhookLogFinishContains).toHaveBeenCalledWith('params', { svix_id: 'msg_1' })
    expect(suppressionUpsert).toHaveBeenCalledWith(expect.objectContaining({
      email: 'guest@example.com',
      reason: 'bounce',
      resend_email_id: 'email-1',
    }), { onConflict: 'email' })
  })

  it("leaves the customer's own address alone when the bounce is for an address typed for one booking", async () => {
    // PR 263 review: a booking may send to the email typed for it (contact_email) under the
    // customer's id. A hard bounce or complaint from that address must not deactivate, or opt out,
    // the different address on the customer's record. The address itself is still suppressed.
    const messageSelectMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'email-message-1', status: 'sent', customer_id: 'customer-1' },
      error: null,
    })
    const messageSelect = vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ maybeSingle: messageSelectMaybeSingle }) })
    const messageUpdate = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({ select: vi.fn().mockResolvedValue({ data: [{ id: 'email-message-1' }], error: null }) }),
    })
    const suppressionUpsert = vi.fn().mockResolvedValue({ error: null })
    const customerSelect = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue({
          data: { id: 'customer-1', email: 'own@example.com', email_delivery_failures: 0 },
          error: null,
        }),
      }),
    })
    const customerUpdate = vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) })

    createAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'webhook_logs') {
          return {
            insert: vi.fn().mockResolvedValue({ error: null }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ contains: vi.fn().mockResolvedValue({ error: null }) }) }),
          }
        }
        if (table === 'email_messages') return { select: messageSelect, update: messageUpdate }
        if (table === 'email_suppressions') return { upsert: suppressionUpsert }
        if (table === 'customers') return { select: customerSelect, update: customerUpdate }
        if (table === 'business_contacts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
            }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
          }
        }
        if (table === 'marketing_do_not_contact') {
          return { upsert: vi.fn().mockResolvedValue({ error: null }), insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        if (table === 'email_webhook_unmatched') return { insert: vi.fn().mockResolvedValue({ error: null }) }
        if (table === 'customer_consents') return { insert: vi.fn().mockResolvedValue({ error: null }) }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    verifyWebhook.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-05-31T12:00:00.000Z',
      data: {
        email_id: 'email-1',
        to: ['Booking.Only@example.com'],
        bounce: { message: 'Mailbox unavailable', type: 'hard', subType: 'general' },
      },
    })

    const { POST } = await import('@/app/api/webhooks/resend/route')
    const response = await POST(new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      headers: { 'svix-id': 'msg_alt', 'svix-timestamp': '1780000000', 'svix-signature': 'v1,test' },
      body: '{}',
    }))

    expect(response.status).toBe(200)
    expect(customerUpdate).not.toHaveBeenCalled()
    expect(suppressionUpsert).toHaveBeenCalledWith(expect.objectContaining({ email: 'booking.only@example.com', reason: 'bounce' }), { onConflict: 'email' })
  })

  it('ignores duplicate svix deliveries before side effects', async () => {
    const webhookLogInsert = vi.fn().mockResolvedValue({
      error: { code: '23505', message: 'duplicate key value violates unique constraint' },
    })
    const webhookLogMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'webhook-log-1', status: 'processed' },
      error: null,
    })
    const webhookLogContains = vi.fn().mockReturnValue({ maybeSingle: webhookLogMaybeSingle })
    const webhookLogEq = vi.fn().mockReturnValue({ contains: webhookLogContains })
    const webhookLogSelect = vi.fn().mockReturnValue({ eq: webhookLogEq })
    const emailMessagesFrom = vi.fn()

    createAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'webhook_logs') {
          return {
            insert: webhookLogInsert,
            select: webhookLogSelect,
          }
        }
        if (table === 'email_messages') {
          emailMessagesFrom()
        }
        if (table === 'business_contacts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
            }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
          }
        }
        if (table === 'marketing_do_not_contact') {
          return { upsert: vi.fn().mockResolvedValue({ error: null }), insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        if (table === 'email_webhook_unmatched') {
          return { insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    verifyWebhook.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-05-31T12:00:00.000Z',
      data: { email_id: 'email-1', to: ['guest@example.com'] },
    })

    const { POST } = await import('@/app/api/webhooks/resend/route')
    const response = await POST(new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'svix-id': 'msg_duplicate',
        'svix-timestamp': '1780000000',
        'svix-signature': 'v1,test',
      },
      body: '{}',
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, duplicate: true })
    expect(emailMessagesFrom).not.toHaveBeenCalled()
  })

  it('takes a passed-on delivery a second time without repeating it (SW-19)', async () => {
    const webhookLogInsert = vi.fn().mockResolvedValue({
      error: { code: '23505', message: 'duplicate key value violates unique constraint' },
    })
    const webhookLogMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'webhook-log-1', status: 'processed' },
      error: null,
    })
    const webhookLogContains = vi.fn().mockReturnValue({ maybeSingle: webhookLogMaybeSingle })
    const webhookLogEq = vi.fn().mockReturnValue({ contains: webhookLogContains })
    const webhookLogSelect = vi.fn().mockReturnValue({ eq: webhookLogEq })
    const emailMessagesFrom = vi.fn()

    createAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'webhook_logs') {
          return {
            insert: webhookLogInsert,
            select: webhookLogSelect,
          }
        }
        if (table === 'email_messages') {
          emailMessagesFrom()
        }
        if (table === 'business_contacts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
            }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
          }
        }
        if (table === 'marketing_do_not_contact') {
          return { upsert: vi.fn().mockResolvedValue({ error: null }), insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        if (table === 'email_webhook_unmatched') {
          return { insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    verifyWebhook.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-05-31T12:00:00.000Z',
      data: { email_id: 'email-1', to: ['guest@example.com'] },
    })

    const { POST } = await import('@/app/api/webhooks/resend/route')
    const { runAsPassedOnEvent } = await import('@/lib/handover/forwardedEvent')
    const request = new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'svix-id': 'msg_duplicate',
        'svix-timestamp': '1780000000',
        'svix-signature': 'v1,test',
      },
      body: JSON.stringify({
        type: 'email.delivered',
        created_at: '2026-05-31T12:00:00.000Z',
        data: { email_id: 'email-1', to: ['guest@example.com'] },
      }),
    })
    const response = await runAsPassedOnEvent(() => POST(request))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, duplicate: true })
    expect(verifyWebhook).not.toHaveBeenCalled()
    expect(emailMessagesFrom).not.toHaveBeenCalled()
  })

  it('does not downgrade newer email message status', async () => {
    const webhookLogInsert = vi.fn().mockResolvedValue({ error: null })
    const webhookLogFinishContains = vi.fn().mockResolvedValue({ error: null })
    const webhookLogFinishEq = vi.fn().mockReturnValue({ contains: webhookLogFinishContains })
    const webhookLogUpdate = vi.fn().mockReturnValue({ eq: webhookLogFinishEq })
    const messageSelectMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'email-message-1', status: 'clicked', customer_id: 'customer-1' },
      error: null,
    })
    const messageSelectEq = vi.fn().mockReturnValue({ maybeSingle: messageSelectMaybeSingle })
    const messageSelect = vi.fn().mockReturnValue({ eq: messageSelectEq })
    const messageUpdateSelect = vi.fn().mockResolvedValue({ data: [{ id: 'email-message-1' }], error: null })
    const messageUpdateEq = vi.fn().mockReturnValue({ select: messageUpdateSelect })
    const messageUpdate = vi.fn().mockReturnValue({ eq: messageUpdateEq })
    const customerSelectMaybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'customer-1', email: 'guest@example.com', email_delivery_failures: 1 },
      error: null,
    })
    const customerSelectEq = vi.fn().mockReturnValue({ maybeSingle: customerSelectMaybeSingle })
    const customerSelect = vi.fn().mockReturnValue({ eq: customerSelectEq })
    const customerUpdateEq = vi.fn().mockResolvedValue({ error: null })
    const customerUpdate = vi.fn().mockReturnValue({ eq: customerUpdateEq })

    createAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'webhook_logs') {
          return {
            insert: webhookLogInsert,
            update: webhookLogUpdate,
          }
        }
        if (table === 'email_messages') {
          return {
            select: messageSelect,
            update: messageUpdate,
          }
        }
        if (table === 'customers') {
          return { select: customerSelect, update: customerUpdate }
        }
        if (table === 'business_contacts') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
            }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
          }
        }
        if (table === 'marketing_do_not_contact') {
          return { upsert: vi.fn().mockResolvedValue({ error: null }), insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        if (table === 'email_webhook_unmatched') {
          return { insert: vi.fn().mockResolvedValue({ error: null }) }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    verifyWebhook.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-05-31T12:00:00.000Z',
      data: { email_id: 'email-1', to: ['guest@example.com'] },
    })

    const { POST } = await import('@/app/api/webhooks/resend/route')
    const response = await POST(new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'svix-id': 'msg_delivered',
        'svix-timestamp': '1780000000',
        'svix-signature': 'v1,test',
      },
      body: '{}',
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(messageUpdate).toHaveBeenCalledWith(expect.objectContaining({
      delivered_at: '2026-05-31T12:00:00.000Z',
    }))
    expect(messageUpdate).toHaveBeenCalledWith(expect.not.objectContaining({
      status: 'delivered',
    }))
    expect(customerSelectEq).toHaveBeenCalledWith('id', 'customer-1')
    expect(customerUpdateEq).toHaveBeenCalledWith('id', 'customer-1')
  })

  it('keeps an event for an email another app sent, and changes nothing else', async () => {
    // 6 October to 2 November 2026: BaronsHub shares the Resend account, Resend refused its weekly
    // update to a Barons address for an old bounce, and this endpoint put her on our block list,
    // so she was dropped from the copies of our invoices.
    const messageUpdate = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({ select: vi.fn().mockResolvedValue({ data: [], error: null }) }),
    })
    const unmatchedInsert = vi.fn().mockResolvedValue({ error: null })
    const webhookLogFinishContains = vi.fn().mockResolvedValue({ error: null })
    const touched: string[] = []

    createAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'webhook_logs') {
          return {
            insert: vi.fn().mockResolvedValue({ error: null }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ contains: webhookLogFinishContains }) }),
          }
        }
        if (table === 'email_messages') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
            }),
            update: messageUpdate,
          }
        }
        if (table === 'email_webhook_unmatched') return { insert: unmatchedInsert }
        touched.push(table)
        return {
          upsert: vi.fn().mockResolvedValue({ error: null }),
          insert: vi.fn().mockResolvedValue({ error: null }),
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              limit: vi.fn().mockResolvedValue({ data: [{ id: 'customer-1', email_delivery_failures: 0 }], error: null }),
            }),
          }),
          update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
        }
      }),
    })

    verifyWebhook.mockReturnValue({
      type: 'email.suppressed',
      created_at: '2026-10-13T08:00:59.503Z',
      data: {
        email_id: 'other-app-email-1',
        from: 'BaronsHub <noreply@auth.orangejelly.co.uk>',
        to: ['Helen.Contact@example.com'],
        suppressed: { type: 'Suppressed', reason: 'previous_bounce', message: 'On the suppression list' },
      },
    })

    const { POST } = await import('@/app/api/webhooks/resend/route')
    const response = await POST(new Request('http://localhost/api/webhooks/resend', {
      method: 'POST',
      headers: { 'svix-id': 'msg_other_app', 'svix-timestamp': '1780000000', 'svix-signature': 'v1,test' },
      body: '{}',
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, unmatched: true })
    expect(unmatchedInsert).toHaveBeenCalledWith(expect.objectContaining({
      provider_message_id: 'other-app-email-1',
      event_type: 'email.suppressed',
      to_address: 'helen.contact@example.com',
    }))
    expect(touched).toEqual([])
    expect(webhookLogFinishContains).toHaveBeenCalledWith('params', { svix_id: 'msg_other_app' })
  })

  describe('a blocking event that arrives before our own send is logged', () => {
    function raceClient(messageRows: Array<{ id: string }>) {
      const unmatchedInsert = vi.fn().mockResolvedValue({ error: null })
      const suppressionUpsert = vi.fn().mockResolvedValue({ error: null })
      const webhookLogUpdate = vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({ contains: vi.fn().mockResolvedValue({ error: null }) }),
      })
      createAdminClient.mockReturnValue({
        from: vi.fn((table: string) => {
          if (table === 'webhook_logs') {
            return { insert: vi.fn().mockResolvedValue({ error: null }), update: webhookLogUpdate }
          }
          if (table === 'email_messages') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: messageRows[0] ? { id: messageRows[0].id, status: 'sent', customer_id: null, business_contact_id: null } : null,
                    error: null,
                  }),
                }),
              }),
              update: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({ select: vi.fn().mockResolvedValue({ data: messageRows, error: null }) }),
              }),
            }
          }
          if (table === 'email_webhook_unmatched') return { insert: unmatchedInsert }
          if (table === 'email_suppressions') return { upsert: suppressionUpsert }
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                limit: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
            update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
          }
        }),
      })
      return { unmatchedInsert, suppressionUpsert, webhookLogUpdate }
    }

    const suppressedEvent = (createdAt: string) => ({
      type: 'email.suppressed',
      created_at: createdAt,
      data: {
        email_id: 'our-email-1',
        to: ['Guest@Example.com'],
        suppressed: { type: 'Suppressed', reason: 'previous_bounce', message: 'On the suppression list' },
      },
    })

    const post = async () => {
      const { POST } = await import('@/app/api/webhooks/resend/route')
      return POST(new Request('http://localhost/api/webhooks/resend', {
        method: 'POST',
        headers: { 'svix-id': 'msg_race', 'svix-timestamp': '1780000000', 'svix-signature': 'v1,test' },
        body: '{}',
      }))
    }

    it('is refused for a retry while fresh, rather than filed as another app\'s', async () => {
      const { unmatchedInsert, suppressionUpsert, webhookLogUpdate } = raceClient([])
      verifyWebhook.mockReturnValue(suppressedEvent(new Date(Date.now() - 2_000).toISOString()))

      const response = await post()

      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ success: false, retry: true })
      expect(unmatchedInsert).not.toHaveBeenCalled()
      expect(suppressionUpsert).not.toHaveBeenCalled()
      // The claim is marked failed, which is what lets the redelivery take it again.
      expect(webhookLogUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
    })

    it('suppresses the address on the redelivery, once the send has been logged', async () => {
      const { suppressionUpsert } = raceClient([{ id: 'email-message-1' }])
      verifyWebhook.mockReturnValue(suppressedEvent(new Date(Date.now() - 6_000).toISOString()))

      const response = await post()

      expect(response.status).toBe(200)
      expect(suppressionUpsert).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'guest@example.com', reason: 'suppression', resend_email_id: 'our-email-1' }),
        { onConflict: 'email' },
      )
    })

    it('is filed as unmatched once the window has passed, so another app\'s event never blocks an address', async () => {
      const { unmatchedInsert, suppressionUpsert } = raceClient([])
      verifyWebhook.mockReturnValue(suppressedEvent(new Date(Date.now() - 11 * 60_000).toISOString()))

      const response = await post()

      expect(response.status).toBe(200)
      expect(unmatchedInsert).toHaveBeenCalledTimes(1)
      expect(suppressionUpsert).not.toHaveBeenCalled()
    })

    it('is filed straight away when it carries no time, so it cannot be retried for ever', async () => {
      const { unmatchedInsert } = raceClient([])
      verifyWebhook.mockReturnValue({ ...suppressedEvent(''), created_at: undefined })

      const response = await post()

      expect(response.status).toBe(200)
      expect(unmatchedInsert).toHaveBeenCalledTimes(1)
    })

    it('does not hold back a non-blocking event, such as a delivery', async () => {
      const { unmatchedInsert } = raceClient([])
      verifyWebhook.mockReturnValue({ ...suppressedEvent(new Date().toISOString()), type: 'email.delivered' })

      const response = await post()

      expect(response.status).toBe(200)
      expect(unmatchedInsert).toHaveBeenCalledTimes(1)
    })
  })

  it('does not use ILIKE email matching for customer health updates', () => {
    const source = readFileSync(join(process.cwd(), 'src/app/api/webhooks/resend/route.ts'), 'utf8')

    expect(source).not.toContain(".ilike('email'")
  })
})
