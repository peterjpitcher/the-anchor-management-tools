// The marketing cron reads the suppression list once per batch and hands each answer to
// sendEmail, which then skips its own read. Every other caller passes nothing and keeps the
// per-send check, and an 'unavailable' answer still refuses a fail-closed send.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const resendSend = vi.hoisted(() => vi.fn())

vi.mock('resend', () => ({
  Resend: vi.fn(function Resend() {
    return { emails: { send: resendSend } }
  }),
}))

vi.mock('@/lib/microsoft-graph', () => ({
  isGraphConfigured: vi.fn(() => false),
}))

const createAdminClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient,
}))

const suppressionReads = vi.hoisted(() => ({ count: 0 }))

function client() {
  const emailLogSelect = vi.fn().mockReturnValue({
    maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'email-log-1' }, error: null }),
  })
  createAdminClient.mockReturnValue({
    from: vi.fn((table: string) => {
      if (table === 'email_suppressions') {
        suppressionReads.count++
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
          }),
        }
      }
      if (table === 'email_messages') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }),
          }),
          insert: vi.fn().mockReturnValue({ select: emailLogSelect }),
          upsert: vi.fn().mockReturnValue({ select: emailLogSelect }),
        }
      }
      throw new Error(`Unexpected table: ${table}`)
    }),
  })
}

describe('sendEmail with a suppression status read by the caller', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    suppressionReads.count = 0
    process.env.EMAIL_PROVIDER = 'resend'
    process.env.RESEND_API_KEY = 're_test'
    process.env.EMAIL_FROM_ADDRESS = 'The Anchor <noreply@auth.orangejelly.co.uk>'
    delete process.env.SUSPEND_ALL_EMAIL
    delete process.env.SUSPEND_ALL_COMMS
    resendSend.mockResolvedValue({ data: { id: 'resend-1' }, error: null })
    client()
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it("uses 'clear' without reading the list again", async () => {
    const { sendEmail } = await import('@/lib/email/emailService')
    const result = await sendEmail({ to: 'guest@example.com', subject: 'Hi', text: 'Hello', suppressionStatus: 'clear' })

    expect(result.success).toBe(true)
    expect(suppressionReads.count).toBe(0)
    expect(resendSend).toHaveBeenCalledTimes(1)
  })

  it("refuses 'suppressed' with the recipient_suppressed code and never asks the provider", async () => {
    const { sendEmail } = await import('@/lib/email/emailService')
    const result = await sendEmail({ to: 'guest@example.com', subject: 'Hi', text: 'Hello', suppressionStatus: 'suppressed' })

    expect(result).toMatchObject({ success: false, code: 'recipient_suppressed' })
    expect(suppressionReads.count).toBe(0)
    expect(resendSend).not.toHaveBeenCalled()
  })

  it("still refuses a fail-closed send when the caller's read was 'unavailable'", async () => {
    const { sendEmail } = await import('@/lib/email/emailService')
    const result = await sendEmail({
      to: 'guest@example.com',
      subject: 'Hi',
      text: 'Hello',
      suppressionMode: 'fail_closed',
      suppressionStatus: 'unavailable',
    })

    expect(result).toMatchObject({ success: false, suppressionCheckUnavailable: true })
    expect(resendSend).not.toHaveBeenCalled()
  })

  it('reads the list itself when the caller passes nothing, as every other sender does', async () => {
    const { sendEmail } = await import('@/lib/email/emailService')
    await sendEmail({ to: 'guest@example.com', subject: 'Hi', text: 'Hello' })

    expect(suppressionReads.count).toBe(1)
  })
})
