import { createAdminClient } from '@/lib/supabase/admin'
import { formatDateInLondon, formatTime12Hour } from '@/lib/dateUtils'
import { ensureReplyInstruction } from '@/lib/sms/support'
import { logger } from '@/lib/logger'
import { sendSMS } from '@/lib/twilio'
import { normalizeBulkRecipientIds, validateBulkSmsRecipientCount } from '@/lib/sms/bulk-dispatch-key'
import { getSmartFirstName, buildSmartFullName } from '@/lib/sms/name-utils'

type BulkSmsRequest = {
  customerIds: string[]
  message: string
  eventId?: string
  categoryId?: string
  bulkJobId?: string
  chunkSize?: number
  concurrency?: number
  batchDelayMs?: number
}

type BulkSmsResult = {
  success: true
  sent: number
  failed: number
  total: number
  results: Array<{ customerId: string; messageSid: string }>
  errors?: Array<{ customerId: string; error: string }>
} | { success: false; error: string }

type BulkAbortSignal = {
  code: string
  error: string
}

function normalizePositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback
  }
  const normalized = Math.floor(value)
  if (normalized < 1) {
    return fallback
  }
  return Math.min(normalized, max)
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback
  }
  const normalized = Math.floor(value)
  if (normalized < 0) {
    return fallback
  }
  return Math.min(normalized, max)
}

export { getSmartFirstName,  } from '@/lib/sms/name-utils'

/** The customer columns the marketing SMS eligibility check reads. */
export interface MarketingSmsEligibilityFields {
  mobile_number?: string | null
  mobile_e164?: string | null
  sms_opt_in?: boolean | null
  marketing_sms_opt_in?: boolean | null
  marketing_sms_opted_out_at?: string | null
  sms_status?: string | null
}

/** The columns to select so `getMarketingSmsIneligibleReason` has everything it reads. */
export const MARKETING_SMS_ELIGIBILITY_COLUMNS =
  'mobile_number, mobile_e164, sms_opt_in, marketing_sms_opt_in, marketing_sms_opted_out_at, sms_status'

export type MarketingSmsIneligibleReason =
  | 'no_mobile'
  | 'no_sms_opt_in'
  | 'no_marketing_sms_opt_in'
  | 'marketing_sms_refused'
  | 'sms_status_blocked'

/**
 * The one rule for who may receive a marketing (bulk) SMS. sendBulkSms applies it at send
 * time, and any screen that previews a marketing audience must apply the same rule, so the
 * count staff approve is the number of people who will actually be texted. Returns null when
 * the customer is eligible.
 */
export function getMarketingSmsIneligibleReason(
  customer: MarketingSmsEligibilityFields
): MarketingSmsIneligibleReason | null {
  const recipient = customer.mobile_e164?.trim() || customer.mobile_number?.trim()
  if (!recipient) return 'no_mobile'
  if (customer.sms_opt_in !== true) return 'no_sms_opt_in'
  if (customer.marketing_sms_opt_in !== true) return 'no_marketing_sms_opt_in'
  // A recorded refusal (NOEVENTS, NOPROMO, a written request) wins even if the opt-in flag
  // was switched back on by mistake.
  if (customer.marketing_sms_opted_out_at) return 'marketing_sms_refused'
  // sms_status is nullable on older rows; only an explicit non-active value blocks.
  const smsStatus = customer.sms_status ?? null
  if (smsStatus !== null && smsStatus !== 'active') return 'sms_status_blocked'
  return null
}

export function isEligibleForMarketingSms(customer: MarketingSmsEligibilityFields): boolean {
  return getMarketingSmsIneligibleReason(customer) === null
}

function applySmartVariables(
  base: string,
  customer: { first_name: string; last_name: string | null },
  eventDetails?: { name: string; date: string; time: string | null },
  categoryDetails?: { name: string | null },
  contactPhone?: string
) {
  let personalized = base

  const smartFirstName = getSmartFirstName(customer.first_name)
  const smartFullName = buildSmartFullName(customer.first_name, customer.last_name)

  personalized = personalized.replace(/{{customer_name}}/g, smartFullName)
  personalized = personalized.replace(/{{first_name}}/g, smartFirstName)
  personalized = personalized.replace(/{{last_name}}/g, customer.last_name || '')
  personalized = personalized.replace(/{{venue_name}}/g, 'The Anchor')
  personalized = personalized.replace(/{{contact_phone}}/g, contactPhone || '')

  if (eventDetails) {
    personalized = personalized.replace(/{{event_name}}/g, eventDetails.name)
    personalized = personalized.replace(
      /{{event_date}}/g,
      formatDateInLondon(eventDetails.date, {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      })
    )
    personalized = personalized.replace(
      /{{event_time}}/g,
      eventDetails.time ? formatTime12Hour(eventDetails.time) : 'TBC'
    )
  }

  if (categoryDetails?.name) {
    personalized = personalized.replace(/{{category_name}}/g, categoryDetails.name)
  }

  return personalized
}

function normalizeAbortErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message
  }

  const record = (error && typeof error === 'object') ? error as Record<string, unknown> : null
  if (record && typeof record.message === 'string' && record.message.trim().length > 0) {
    return record.message
  }

  return 'Unexpected SMS send exception'
}

/** Extract safety-related fields from an SMS result or thrown error object. */
function extractSafetyFields(obj: unknown): { code: string | null; logFailure: boolean } {
  const record = (obj && typeof obj === 'object') ? obj as Record<string, unknown> : null
  const code = record && typeof record.code === 'string' ? record.code : null
  const logFailure = (record?.logFailure === true) || code === 'logging_failed'
  return { code, logFailure }
}

function resolveAbortSignalFromThrownSendError(error: unknown): BulkAbortSignal {
  const { code: thrownCode, logFailure: thrownLogFailure } = extractSafetyFields(error)
  const errorMessage = normalizeAbortErrorMessage(error)

  if (thrownLogFailure) {
    return {
      code: 'logging_failed',
      error: errorMessage,
    }
  }

  if (
    thrownCode === 'safety_unavailable'
    || thrownCode === 'idempotency_conflict'
    || thrownCode === 'logging_failed'
  ) {
    return {
      code: thrownCode,
      error: errorMessage,
    }
  }

  // sendSMS is expected to return structured failures. A thrown exception indicates
  // the safety pipeline is degraded, so abort fanout to fail closed.
  return {
    code: 'safety_unavailable',
    error: errorMessage,
  }
}

export async function sendBulkSms(request: BulkSmsRequest): Promise<BulkSmsResult> {
  try {
    const { customerIds, message, eventId, categoryId } = request
    const normalizedCustomerIds = normalizeBulkRecipientIds(customerIds)
    const recipientLimitError = validateBulkSmsRecipientCount(normalizedCustomerIds.length)
    const chunkSize = normalizePositiveInt(request.chunkSize, 25, 100)
    // Reliability hardening: keep dispatch single-flight so a fatal safety signal
    // can halt fanout before additional in-flight sends are started.
    const concurrency = normalizePositiveInt(request.concurrency, 1, 1)
    const batchDelayMs = normalizeNonNegativeInt(request.batchDelayMs, 400, 60_000)
    const bulkJobId = request.bulkJobId ?? 'direct'

    if (normalizedCustomerIds.length === 0) {
      return { success: false, error: 'No recipients provided for bulk SMS' }
    }

    if (recipientLimitError) {
      return { success: false, error: recipientLimitError }
    }

    const supabase = createAdminClient()

    const contactPhone = process.env.NEXT_PUBLIC_CONTACT_PHONE_NUMBER
      || process.env.TWILIO_PHONE_NUMBER
      || '01753682707'

    // Load customers
    const { data: customers, error: customerError } = await supabase
      .from('customers')
      .select('id, first_name, last_name, mobile_number, mobile_e164, sms_opt_in, sms_status, marketing_sms_opt_in, marketing_sms_opted_out_at')
      .in('id', normalizedCustomerIds)

    if (customerError) {
      logger.error('Bulk SMS blocked because customer lookup failed', {
        metadata: {
          bulkJobId,
          error: customerError.message,
        },
      })
      return { success: false, error: 'Failed to load customers for bulk SMS' }
    }

    if (!customers || customers.length === 0) {
      return { success: false, error: 'No valid customers found' }
    }

    // Load event/category context if provided
    let eventDetails: { name: string; date: string; time: string | null } | null = null
    let categoryDetails: { name: string | null } | null = null

    if (eventId) {
      const { data: event, error: eventError } = await supabase
        .from('events')
        .select('name, date, time, promo_sms_enabled')
        .eq('id', eventId)
        .maybeSingle()

      if (eventError) {
        logger.error('Bulk SMS blocked because event context lookup failed', {
          metadata: { bulkJobId, eventId, error: eventError.message },
        })
        return { success: false, error: 'Failed to load event context for bulk SMS' }
      }

      if (!event) {
        return { success: false, error: 'Event not found for bulk SMS context' }
      }

      if ((event as { promo_sms_enabled?: boolean | null }).promo_sms_enabled === false) {
        logger.warn('Bulk SMS blocked because promotional SMS is disabled for event', {
          metadata: { bulkJobId, eventId },
        })
        return { success: false, error: 'Promotional SMS is disabled for this event' }
      }

      eventDetails = { name: event.name, date: event.date, time: event.time }
    }

    if (categoryId) {
      const { data: category, error: categoryError } = await supabase
        .from('event_categories')
        .select('name')
        .eq('id', categoryId)
        .maybeSingle()

      if (categoryError) {
        logger.error('Bulk SMS blocked because category context lookup failed', {
          metadata: { bulkJobId, categoryId, error: categoryError.message },
        })
        return { success: false, error: 'Failed to load category context for bulk SMS' }
      }

      if (!category) {
        return { success: false, error: 'Category not found for bulk SMS context' }
      }

      categoryDetails = { name: category.name }
    }

    const validCustomers = customers.filter(customer => {
      const reason = getMarketingSmsIneligibleReason(customer)
      if (reason) {
        logger.debug('Skipping customer not eligible for marketing SMS', {
          metadata: { customerId: customer.id, reason, smsStatus: customer.sms_status ?? null },
        })
        return false
      }
      return true
    })

    if (validCustomers.length === 0) {
      return { success: false, error: 'No customers eligible for marketing SMS' }
    }

    const results: Array<{ customerId: string; messageSid: string }> = []
    const errors: Array<{ customerId: string; error: string }> = []
    const abort = { current: null as { code: string; error: string } | null }

    function shouldAbortBulkSend(code: unknown): boolean {
      // Fatal safety signals: we cannot safely continue sending in a loop.
      return (
        code === 'safety_unavailable'
        || code === 'idempotency_conflict'
        || code === 'logging_failed'
      )
    }

    for (let i = 0; i < validCustomers.length; i += chunkSize) {
      const chunk = validCustomers.slice(i, i + chunkSize)
      for (let j = 0; j < chunk.length; j += concurrency) {
        if (abort.current) {
          break
        }

        const window = chunk.slice(j, j + concurrency)
        await Promise.all(
          window.map(async customer => {
            try {
              if (abort.current) {
                errors.push({
                  customerId: customer.id,
                  error: `Aborted bulk send due to prior safety failure (${abort.current.code})`
                })
                return
              }

              const personalized = applySmartVariables(
                message,
                { first_name: customer.first_name, last_name: customer.last_name },
                eventDetails ?? undefined,
                categoryDetails ?? undefined,
                contactPhone
              )
              const messageWithSupport = ensureReplyInstruction(personalized, contactPhone)
              const recipient =
                typeof customer.mobile_e164 === 'string' && customer.mobile_e164.trim().length > 0
                  ? customer.mobile_e164
                  : customer.mobile_number

              const sendResult = await sendSMS(recipient as string, messageWithSupport, {
                customerId: customer.id,
                metadata: {
                  template_key: 'bulk_sms_campaign',
                  trigger_type: 'bulk_sms_campaign',
                  bulk_sms: true,
                  bulk_job_id: bulkJobId,
                  event_id: eventId,
                  category_id: categoryId
                }
              })

              const { code: fatalCode, logFailure } = extractSafetyFields(sendResult)

              if (!abort.current && (logFailure || shouldAbortBulkSend(fatalCode))) {
                abort.current = {
                  code: String(fatalCode ?? 'fatal'),
                  error: logFailure
                    ? 'SMS sent but message persistence failed'
                    : sendResult.error || 'Bulk send aborted by safety guard'
                }
              }

              if (!sendResult.success) {
                errors.push({
                  customerId: customer.id,
                  error: sendResult.error || 'Failed to send SMS'
                })
                return
              }

              const deliveryToken =
                sendResult.sid ||
                (sendResult.deferred ? `deferred:${bulkJobId}:${customer.id}` : null) ||
                (sendResult.suppressed ? `suppressed:${bulkJobId}:${customer.id}` : null)

              if (!deliveryToken) {
                errors.push({
                  customerId: customer.id,
                  error: 'SMS send succeeded but no delivery reference was returned'
                })
                return
              }

              results.push({
                customerId: customer.id,
                messageSid: deliveryToken
              })
            } catch (error) {
              if (!abort.current) {
                abort.current = resolveAbortSignalFromThrownSendError(error)
              }

              logger.error('Failed to send SMS to customer', {
                error: error as Error,
                metadata: {
                  customerId: customer.id,
                  bulkJobId,
                  abortCode: abort.current?.code ?? null,
                }
              })
              errors.push({
                customerId: customer.id,
                error: normalizeAbortErrorMessage(error)
              })
            }
          })
        )
      }

      if (abort.current) {
        logger.error('Bulk SMS aborted due to safety failure', {
          metadata: {
            bulkJobId,
            code: abort.current.code,
            error: abort.current.error,
            sent: results.length,
            failed: errors.length,
            total: validCustomers.length
          }
        })

        return {
          success: false,
          error: `Bulk SMS aborted due to safety failure (${abort.current.code}): ${abort.current.error}`
        }
      }

      if (i + chunkSize < validCustomers.length) {
        await new Promise(resolve => setTimeout(resolve, batchDelayMs))
      }
    }

    logger.info('Bulk SMS batch complete', {
      metadata: {
        total: validCustomers.length,
        sent: results.length,
        failed: errors.length,
        bulkJobId
      }
    })

    return {
      success: true,
      sent: results.length,
      failed: errors.length,
      total: validCustomers.length,
      results,
      errors: errors.length > 0 ? errors : undefined
    }
  } catch (error) {
    logger.error('Bulk SMS batch failed', { error: error as Error })
    return { success: false, error: 'Failed to send bulk SMS' }
  }
}
