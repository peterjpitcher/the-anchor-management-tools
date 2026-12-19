import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const authorizeCronRequestMock = vi.fn()
vi.mock('@/lib/cron-auth', () => ({
  authorizeCronRequest: (request: unknown) => authorizeCronRequestMock(request),
}))

const createAdminClientMock = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => createAdminClientMock(),
}))

const logAuditEventMock = vi.fn()
vi.mock('@/app/actions/audit', () => ({
  logAuditEvent: (payload: unknown) => logAuditEventMock(payload),
}))

const applyLabelsRetroactivelyMock = vi.fn()
vi.mock('@/services/customer-labels', () => ({
  CustomerLabelService: {
    applyLabelsRetroactively: () => applyLabelsRetroactivelyMock(),
  },
}))

import { GET } from '@/app/api/cron/apply-customer-labels/route'

describe('/api/cron/apply-customer-labels health checks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns ok for health checks without performing RPC or audit writes', async () => {
    authorizeCronRequestMock.mockReturnValue({ authorized: true })

    const request = new NextRequest(
      'http://localhost/api/cron/apply-customer-labels?health=true',
      {
        method: 'GET',
        headers: { Authorization: 'Bearer test' },
      },
    )

    const response = await GET(request as any)
    expect(response.status).toBe(200)

    const payload = await response.json()
    expect(payload).toEqual(
      expect.objectContaining({
        status: 'ok',
        service: 'cron-apply-customer-labels',
      }),
    )

    expect(createAdminClientMock).not.toHaveBeenCalled()
    expect(applyLabelsRetroactivelyMock).not.toHaveBeenCalled()
    expect(logAuditEventMock).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated health checks', async () => {
    authorizeCronRequestMock.mockReturnValue({ authorized: false, reason: 'missing' })

    const request = new NextRequest(
      'http://localhost/api/cron/apply-customer-labels?health=true',
      { method: 'GET' },
    )

    const response = await GET(request as any)
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })

    expect(createAdminClientMock).not.toHaveBeenCalled()
    expect(logAuditEventMock).not.toHaveBeenCalled()
  })
})


describe('/api/cron/apply-customer-labels run', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authorizeCronRequestMock.mockReturnValue({ authorized: true })
  })

  it('runs the shared label path, expiry included, and reports the counts', async () => {
    applyLabelsRetroactivelyMock.mockResolvedValue({
      applied: [
        { customer_id: 'c1', applied_labels: ['Regular', 'Event Booker'] },
        { customer_id: 'c2', applied_labels: ['At Risk'] },
      ],
      expiredNewCustomer: 4,
      statsRebuildFailed: false,
    })

    const response = await GET(new NextRequest('http://localhost/api/cron/apply-customer-labels') as any)
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(applyLabelsRetroactivelyMock).toHaveBeenCalledTimes(1)
    expect(createAdminClientMock).not.toHaveBeenCalled()
    expect(payload).toEqual(expect.objectContaining({
      success: true,
      applied: 3,
      customers_labelled: 2,
      expired: 4,
      stats_rebuild_failed: false,
    }))
    expect(logAuditEventMock).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'cron_apply_labels',
      additional_info: expect.objectContaining({ new_customer_labels_expired: 4, stats_rebuild_failed: false }),
    }))
  })

  it('says so when the stats rebuild failed', async () => {
    applyLabelsRetroactivelyMock.mockResolvedValue({ applied: [], expiredNewCustomer: 0, statsRebuildFailed: true })

    const response = await GET(new NextRequest('http://localhost/api/cron/apply-customer-labels') as any)
    const payload = await response.json()

    expect(payload.stats_rebuild_failed).toBe(true)
    expect(payload.message).toContain('stats rebuild failed')
    expect(logAuditEventMock).toHaveBeenCalledWith(expect.objectContaining({
      additional_info: expect.objectContaining({ stats_rebuild_failed: true }),
    }))
  })

  it('answers 500 when applying the labels fails', async () => {
    applyLabelsRetroactivelyMock.mockRejectedValue(new Error('rpc failed'))

    const response = await GET(new NextRequest('http://localhost/api/cron/apply-customer-labels') as any)

    expect(response.status).toBe(500)
    expect(logAuditEventMock).not.toHaveBeenCalled()
  })
})
