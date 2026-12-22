import { beforeEach, describe, expect, it, vi } from 'vitest'

const { captureException, captureMessage } = vi.hoisted(() => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}))

vi.mock('@sentry/nextjs', () => ({ captureException, captureMessage }))
vi.mock('@/lib/sentry/options', () => ({ sentryEnabled: true }))

import { logger } from '@/lib/logger'

describe('logger and Sentry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('sends an Error to captureException with tag, user id and scrubbed extra', () => {
    const error = new Error('boom')
    logger.error('Failed to send', {
      error,
      action: 'sendSms',
      userId: 'user-1',
      metadata: { customerEmail: 'a@b.com', note: 'ring 07700 900123', bookingId: 'b-1' },
    })

    expect(captureException).toHaveBeenCalledTimes(1)
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { action: 'sendSms' },
      user: { id: 'user-1' },
      extra: {
        logMessage: 'Failed to send',
        customerEmail: '[redacted]',
        note: '[redacted]',
        bookingId: 'b-1',
      },
    })
    expect(captureMessage).not.toHaveBeenCalled()
  })

  it('sends a plain message when there is no Error', () => {
    logger.error('Cannot reach a@b.com')
    expect(captureException).not.toHaveBeenCalled()
    expect(captureMessage).toHaveBeenCalledWith(
      'Cannot reach [email]',
      expect.objectContaining({ level: 'error' }),
    )
  })

  it('does not forward warn, info or debug', () => {
    logger.warn('careful', { error: new Error('x') })
    logger.info('fyi')
    logger.debug('detail')
    expect(captureException).not.toHaveBeenCalled()
    expect(captureMessage).not.toHaveBeenCalled()
  })

  it('never throws when Sentry does', () => {
    captureException.mockImplementationOnce(() => {
      throw new Error('sentry down')
    })
    expect(() => logger.error('x', { error: new Error('y') })).not.toThrow()
  })

  // 22 December 2026: a failed write logs the Supabase error object, whose details quote the row.
  it('keeps a refused row, a job payload and health fields out of Sentry', () => {
    const row = 'Failing row contains (b-1, 4, severe nut allergy, wheelchair access)'
    logger.error('Failed to update booking', {
      // supabase-js hands back a plain object, not an Error, so the cast matches what really arrives.
      error: { code: '23514', message: `violates check constraint "x" ${row}`, details: row, hint: 'nut allergy' } as unknown as Error,
      metadata: {
        payload: { to: '+447700900123', message: 'Your table, nut allergy noted' },
        allergies: 'nuts',
        dietaryNote: 'coeliac',
        specialRequirements: 'wheelchair',
        internal_notes: 'nut allergy',
        bookingId: 'b-1',
      },
    })
    const sent = JSON.stringify([captureException.mock.calls, captureMessage.mock.calls])
    expect(sent).not.toMatch(/allergy|nuts|coeliac|wheelchair|07700/)
    expect(sent).toContain('23514')
    expect(sent).toContain('b-1')
  })
})
