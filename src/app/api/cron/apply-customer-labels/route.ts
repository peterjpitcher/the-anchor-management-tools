import { NextRequest, NextResponse } from 'next/server'
import { CustomerLabelService } from '@/services/customer-labels'
import { logAuditEvent } from '@/app/actions/audit'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { logger } from '@/lib/logger'

// Its own time limit rather than the 15-second project default (BK-212).
export const maxDuration = 60

function isHealthCheck(request: NextRequest): boolean {
  return request.nextUrl.searchParams.get('health') === 'true'
}

export async function GET(request: NextRequest) {
  logger.info('[Cron] Customer labels endpoint called')
  
  try {
    // Verify this is a Vercel cron request
    const authResult = authorizeCronRequest(request)

    if (!authResult.authorized) {
      console.error('[Cron] Authorization failed. Missing cron credentials')
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      )
    }

    if (isHealthCheck(request)) {
      return NextResponse.json({
        status: 'ok',
        service: 'cron-apply-customer-labels',
        timestamp: new Date().toISOString(),
      })
    }

    logger.info('[Cron] Starting customer label application')

    // The same path as the "apply labels" button: rebuild the category stats, apply the
    // automatic labels, then expire "New Customer" for anyone past the 30-day window. The cron
    // used to copy the first two steps and never ran the expiry, so the label stayed on forever.
    const { applied, expiredNewCustomer, statsRebuildFailed } =
      await CustomerLabelService.applyLabelsRetroactively()

    const labelsApplied = applied.reduce((total, entry) => total + entry.applied_labels.length, 0)

    await logAuditEvent({
      operation_type: 'cron_apply_labels',
      resource_type: 'customer_labels',
      operation_status: 'success',
      additional_info: {
        source: 'cron',
        customers_labelled: applied.length,
        labels_applied: labelsApplied,
        new_customer_labels_expired: expiredNewCustomer,
        stats_rebuild_failed: statsRebuildFailed,
        timestamp: new Date().toISOString()
      }
    })

    const summary = {
      customersLabelled: applied.length,
      labelsApplied,
      newCustomerLabelsExpired: expiredNewCustomer,
      statsRebuildFailed,
    }

    if (statsRebuildFailed) {
      logger.warn('[Cron] Customer labels applied, but the category stats rebuild failed', { metadata: summary })
    } else {
      logger.info('[Cron] Customer labels applied successfully', { metadata: summary })
    }

    return NextResponse.json({
      success: true,
      message: statsRebuildFailed
        ? 'Customer labels applied, but the category stats rebuild failed, so labels used the previous stats'
        : 'Customer labels applied successfully',
      applied: labelsApplied,
      customers_labelled: applied.length,
      expired: expiredNewCustomer,
      stats_rebuild_failed: statsRebuildFailed,
      timestamp: new Date().toISOString()
    })
  } catch (error) {
    console.error('[Cron] Failed to apply customer labels:', error)
    return NextResponse.json(
      { error: 'Failed to apply customer labels' },
      { status: 500 }
    )
  }
}
