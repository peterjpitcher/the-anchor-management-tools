import { createAdminClient } from '@/lib/supabase/admin';
import { ensureReplyInstruction } from '@/lib/sms/support';
import { env } from '@/lib/env';
import { sendSMS } from '@/lib/twilio';
import { createHash } from 'crypto';
import { attachSentBy } from '@/lib/messages/sent-by';
import type { CommunicationChannel, CustomerCommunication } from '@/types/communications';

/** The six SMS fields on a customer row that the SMS stats report back. */
export interface CustomerSmsState {
  sms_opt_in: boolean | null;
  sms_delivery_failures: number | null;
  last_sms_failure_reason: string | null;
  last_successful_sms_at: string | null;
  sms_deactivated_at: string | null;
  sms_deactivation_reason: string | null;
}

/** How many messages the customer page shows at first, and adds with each "Load older". */
export const CUSTOMER_MESSAGES_PAGE_SIZE = 50;

export interface CustomerMessagesPageOptions {
  limit?: number;
  /** The oldest message already shown: the page returned is older than it. */
  before?: { createdAt: string; id: string };
}

/** The customer_communications columns the thread reads. */
interface CustomerThreadRow {
  id: string;
  customer_id: string;
  channel: string;
  direction: string;
  status: string | null;
  subject: string | null;
  body_text: string | null;
  from_address: string | null;
  to_address: string | null;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  failed_at: string | null;
  read_at: string | null;
  opened_at: string | null;
  clicked_at: string | null;
  bounced_at: string | null;
  staff_read_at: string | null;
  replied_at: string | null;
  has_attachments: boolean | null;
  twilio_message_sid: string | null;
  resend_message_id: string | null;
  cost: number | null;
  segments: number | null;
  updated_at: string | null;
}

/**
 * A thread row as the shared communication type. The columns left out of the read are given
 * empty values: the thread shows the plain-text body and never reads them.
 */
function toThreadCommunication(row: CustomerThreadRow): CustomerCommunication {
  return {
    id: row.id,
    customer_id: row.customer_id,
    channel: row.channel as CommunicationChannel,
    direction: row.direction === 'inbound' ? 'inbound' : 'outbound',
    status: row.status ?? '',
    subject: row.subject,
    body_text: row.body_text,
    body_html: null,
    from_address: row.from_address,
    to_address: row.to_address,
    created_at: row.created_at,
    sent_at: row.sent_at,
    delivered_at: row.delivered_at,
    failed_at: row.failed_at,
    read_at: row.read_at,
    opened_at: row.opened_at,
    clicked_at: row.clicked_at,
    bounced_at: row.bounced_at,
    staff_read_at: row.staff_read_at,
    replied_at: row.replied_at,
    delivery_history: [],
    has_attachments: row.has_attachments === true,
    attachments: null,
    engagement: {},
    context: {},
    twilio_message_sid: row.twilio_message_sid,
    resend_message_id: row.resend_message_id,
    cost: row.cost,
    segments: row.segments,
    updated_at: row.updated_at,
  };
}

export class MessageService {
  static async getUnreadCounts(customerIds?: string[]) {
    const supabase = createAdminClient();

    const uniqueCustomerIds = customerIds
      ? Array.from(new Set(customerIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
      : null;

    if (uniqueCustomerIds && uniqueCustomerIds.length === 0) {
      return {};
    }

    let messageQuery = supabase
      .from('messages')
      .select('customer_id')
      .eq('direction', 'inbound')
      .is('read_at', null);

    if (uniqueCustomerIds) {
      messageQuery = messageQuery.in('customer_id', uniqueCustomerIds);
    }

    let emailQuery = (supabase.from('email_messages') as any)
      .select('customer_id')
      .eq('direction', 'inbound')
      .is('staff_read_at', null);

    if (uniqueCustomerIds) {
      emailQuery = emailQuery.in('customer_id', uniqueCustomerIds);
    }

    const [messageResult, emailResult] = await Promise.all([messageQuery, emailQuery]);
    const { data, error } = messageResult;
    const { data: emailData, error: emailError } = emailResult;
    
    if (error || emailError) {
      throw new Error('Failed to fetch unread counts');
    }
    
    const counts: Record<string, number> = {};
    data?.forEach(message => {
      counts[message.customer_id] = (counts[message.customer_id] || 0) + 1;
    });
    emailData?.forEach((message: { customer_id: string | null }) => {
      if (!message.customer_id) return;
      counts[message.customer_id] = (counts[message.customer_id] || 0) + 1;
    });
    
    return counts;
  }

  static async getTotalUnreadCount() {
    const supabase = createAdminClient();
    
    const [messageResult, emailResult] = await Promise.all([
      supabase
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('direction', 'inbound')
        .is('read_at', null),
      (supabase.from('email_messages') as any)
        .select('id', { count: 'exact', head: true })
        .eq('direction', 'inbound')
        .is('staff_read_at', null),
    ]);
    
    if (messageResult.error || emailResult.error) {
      throw new Error('Failed to fetch total unread count');
    }
    
    return (messageResult.count || 0) + (emailResult.count || 0);
  }

  static async markMessagesAsRead(customerId: string) {
    const supabase = createAdminClient();
    
    const nowIso = new Date().toISOString();
    const [messageResult, emailResult] = await Promise.all([
      supabase
        .from('messages')
        .update({ read_at: nowIso })
        .eq('customer_id', customerId)
        .eq('direction', 'inbound')
        .is('read_at', null),
      (supabase.from('email_messages') as any)
        .update({ staff_read_at: nowIso, status: 'read', updated_at: nowIso })
        .eq('customer_id', customerId)
        .eq('direction', 'inbound')
        .is('staff_read_at', null),
    ]);
    
    if (messageResult.error || emailResult.error) {
      throw new Error('Failed to mark messages as read');
    }
  }

  /** userId is the member of staff who typed the reply, recorded on the message (BK-182). */
  static async sendReply(customerId: string, message: string, userId?: string | null) {
    const supabase = createAdminClient();
    
    // Get customer details
    const { data: customer, error: customerError } = await supabase
      .from('customers')
      .select('first_name, last_name, mobile_number')
      .eq('id', customerId)
      .single();
    
    if (customerError || !customer) {
      throw new Error('Customer not found');
    }
    
    // Check if customer has opted out
    const { data: optInData, error: optInError } = await supabase
      .from('customers')
      .select('sms_opt_in')
      .eq('id', customerId)
      .single();
    
    if (optInError || !optInData?.sms_opt_in) {
      throw new Error('Customer has opted out of SMS messages');
    }
    
    const supportPhone = env.NEXT_PUBLIC_CONTACT_PHONE_NUMBER || env.TWILIO_PHONE_NUMBER || null;
    const messageWithSupport = ensureReplyInstruction(message, supportPhone);
    const messageStage = createHash('sha256').update(messageWithSupport).digest('hex').slice(0, 16);

    // Send SMS via enhanced sendSMS which handles logging
    const result = await sendSMS(customer.mobile_number, messageWithSupport, {
      customerId,
      metadata: {
        template_key: 'message_thread_reply',
        trigger_type: 'message_thread_reply',
        stage: messageStage,
        type: 'reply',
        source: 'message_thread',
        ...(userId ? { sent_by_user_id: userId } : {})
      }
    });

    const smsCode = result?.code;
    const smsLogFailure = result?.logFailure === true || smsCode === 'logging_failed';

    if (!result.success) {
      return {
        success: false,
        error: result.error || 'Failed to send SMS',
        code: smsCode,
        logFailure: smsLogFailure,
      };
    }
    
    return {
      success: true,
      messageSid: result.sid,
      status: result.status,
      code: smsCode,
      logFailure: smsLogFailure,
      // The reply dedupe key is a hash of the body, so sending the same text to
      // the same customer twice inside the idempotency window is suppressed and
      // no SMS goes out. Dropping this flag here made the inbox report "Message
      // sent" for a message the customer never received.
      suppressed: result.suppressed === true,
      suppressionReason: result.suppressionReason,
      // Quiet hours defer the send to a job queue and still return success. The
      // inbox reported that as "Message sent", so staff believed a customer had
      // been texted back when nothing would go out until the morning.
      deferred: result.deferred === true,
      scheduledFor: result.scheduledFor ?? null,
    };
  }

  /**
   * Outbound SMS counts for one customer, with the customer's SMS state.
   *
   * A caller that has already read the customer row (the customer page loads it with everything
   * else) passes those six fields as `knownCustomer`, so the row is not read a second time.
   * Left out, the row is read here, as before.
   */
  static async getCustomerSmsStats(customerId: string, knownCustomer?: CustomerSmsState) {
    const supabase = createAdminClient();

    const customerPromise: Promise<CustomerSmsState> = knownCustomer
      ? Promise.resolve(knownCustomer)
      : Promise.resolve(
          supabase
            .from('customers')
            .select('sms_opt_in, sms_delivery_failures, last_sms_failure_reason, last_successful_sms_at, sms_deactivated_at, sms_deactivation_reason')
            .eq('id', customerId)
            .single()
        ).then(({ data, error }) => {
          if (error) {
            throw new Error(error.message);
          }
          return data as CustomerSmsState;
        });

    const [
      customer,
      totalResult,
      deliveredResult,
      failedResult,
      recentMessagesResult
    ] = await Promise.all([
      customerPromise,
      supabase
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('customer_id', customerId)
        .eq('direction', 'outbound'),
      supabase
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('customer_id', customerId)
        .eq('direction', 'outbound')
        .eq('twilio_status', 'delivered'),
      supabase
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('customer_id', customerId)
        .eq('direction', 'outbound')
        .in('twilio_status', ['failed', 'undelivered']),
      supabase
        .from('messages')
        .select('twilio_status, created_at')
        .eq('customer_id', customerId)
        .eq('direction', 'outbound')
        .order('created_at', { ascending: false })
        .limit(10)
    ]);

    if (totalResult.error) {
      throw new Error(totalResult.error.message);
    }
    if (deliveredResult.error) {
      throw new Error(deliveredResult.error.message);
    }
    if (failedResult.error) {
      throw new Error(failedResult.error.message);
    }
    if (recentMessagesResult.error) {
      throw new Error(recentMessagesResult.error.message);
    }

    const totalMessages = totalResult.count || 0;
    const deliveredMessages = deliveredResult.count || 0;
    const failedMessages = failedResult.count || 0;
    const deliveryRate = totalMessages > 0 ? (deliveredMessages / totalMessages) * 100 : 0;

    return {
      customer,
      stats: {
        totalMessages,
        deliveredMessages,
        failedMessages,
        deliveryRate: deliveryRate.toFixed(1),
        recentMessages: recentMessagesResult.data || []
      }
    };
  }

  /**
   * One page of a customer's message thread (texts, WhatsApp and email), oldest first.
   *
   * The newest `limit` messages (default 50) are read newest first, so a long history is never
   * read whole, then turned round for display. `before` asks for the page older than a message
   * already on screen ("Load older"). `hasMore` says whether anything older is left.
   *
   * Only the columns the thread uses are read: the HTML body, delivery history, engagement,
   * attachment list and context of every email were the bulk of the old `select('*')` and are
   * never shown here.
   */
  static async getCustomerMessages(
    customerId: string,
    options: CustomerMessagesPageOptions = {}
  ): Promise<{ messages: CustomerCommunication[]; hasMore: boolean }> {
    const supabase = createAdminClient();
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? CUSTOMER_MESSAGES_PAGE_SIZE), 1), 200);

    let query = supabase
      .from('customer_communications')
      .select(
        'id, customer_id, channel, direction, status, subject, body_text, from_address, to_address, created_at, sent_at, delivered_at, failed_at, read_at, opened_at, clicked_at, bounced_at, staff_read_at, replied_at, has_attachments, twilio_message_sid, resend_message_id, cost, segments, updated_at'
      )
      .eq('customer_id', customerId);

    if (options.before) {
      // Older than the oldest message on screen; the id breaks a tie between two messages
      // stamped in the same instant, so none is skipped or shown twice.
      const createdAt = JSON.stringify(options.before.createdAt);
      const id = JSON.stringify(options.before.id);
      query = query.or(`created_at.lt.${createdAt},and(created_at.eq.${createdAt},id.lt.${id})`);
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);

    if (error) {
      throw new Error(error.message);
    }

    const rows = (data ?? []) as CustomerThreadRow[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse().map(toThreadCommunication);

    // Names the member of staff on texts they typed by hand (BK-182).
    return { messages: await attachSentBy(supabase, page), hasMore };
  }

  static async getDeliveryFailureReport() {
    const supabase = createAdminClient();

    // Get customers with delivery failures
    const { data: customers, error } = await supabase
      .from('customers')
      .select('*, recent_messages:messages(twilio_status, error_code, error_message, created_at)')
      .or('sms_opt_in.eq.false,sms_delivery_failures.gt.0')
      .order('sms_delivery_failures', { ascending: false });

    if (error) {
      throw new Error(error.message);
    }

    return { customers: customers || [] };
  }

  static async getSmsDeliveryStats() {
    const supabase = createAdminClient();

    // Get overall message statistics for the last 30 days
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const { data: messages, error } = await supabase
      .from('messages')
      .select('twilio_status, price, created_at')
      .eq('direction', 'outbound')
      .gte('created_at', thirtyDaysAgo.toISOString());

    if (error) {
      throw new Error(error.message);
    }

    // Calculate statistics
    const totalMessages = messages?.length || 0;
    const statusCounts = messages?.reduce((acc: Record<string, number>, msg) => {
      const status = msg.twilio_status || 'unknown';
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    }, {}) || {};

    const totalCost = messages?.reduce((sum, msg) => sum + (msg.price || 0), 0) || 0;

    // Get active vs inactive customers
    const { data: customerStats, error: customerError } = await supabase
      .from('customers')
      .select('sms_opt_in');

    if (customerError) {
      throw new Error(customerError.message);
    }

    const activeCustomers = customerStats?.filter(c => c.sms_opt_in).length || 0;
    const inactiveCustomers = customerStats?.filter(c => !c.sms_opt_in).length || 0;

    return {
      messages: {
        total: totalMessages,
        byStatus: statusCounts,
        totalCost: totalCost.toFixed(2),
        deliveryRate: totalMessages > 0 ? ((statusCounts.delivered || 0) / totalMessages * 100).toFixed(1) : '0'
      },
      customers: {
        active: activeCustomers,
        inactive: inactiveCustomers,
        total: activeCustomers + inactiveCustomers
      }
    };
  }
}
