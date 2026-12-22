'use client'

import { useEffect, useState } from 'react'
import { Alert, Badge, Button, Card, CardHeader, DescriptionList, Icon, toast } from '@/ds'
import { toggleCustomerSmsOptIn, toggleCustomerWhatsAppOptIn } from '@/app/actions/customerSmsActions'
import type { CustomerEmailBlock } from '@/app/actions/emailSuppressionActions'
import { CONTACT_CHANNEL_TONE } from '../../_shared/status-ui'
import { formatLondonDateTime } from '../_lib/format'
import type { CustomerDetail, SmsStatsSummary } from '../_lib/types'

interface ContactPreferencesCardProps {
  customer: CustomerDetail
  smsStats: SmsStatsSummary | null
  emailBlock: CustomerEmailBlock | null
  canManageContactPreferences: boolean
  canManageWhatsAppOptIn: boolean
  canViewContactPreferences: boolean
}

interface WhatsAppState {
  optIn: boolean | null
  status: string | null
  deliveryFailures: number | null
}

function whatsAppStateOf(customer: CustomerDetail): WhatsAppState {
  return {
    optIn: customer.whatsappOptIn,
    status: customer.whatsappStatus,
    deliveryFailures: customer.whatsappDeliveryFailures,
  }
}

export function ContactPreferencesCard({
  customer,
  smsStats,
  emailBlock,
  canManageContactPreferences,
  canManageWhatsAppOptIn,
  canViewContactPreferences,
}: ContactPreferencesCardProps): React.JSX.Element {
  const [smsOptIn, setSmsOptIn] = useState(customer.smsOptIn)
  const [whatsApp, setWhatsApp] = useState<WhatsAppState>(() => whatsAppStateOf(customer))
  const [togglingSms, setTogglingSms] = useState(false)
  const [togglingWhatsApp, setTogglingWhatsApp] = useState(false)

  // The toggles revalidate the page; the server's values win once they arrive.
  useEffect(() => {
    setSmsOptIn(customer.smsOptIn)
    setWhatsApp(whatsAppStateOf(customer))
  }, [customer])

  async function handleToggleSms() {
    setTogglingSms(true)
    const newOptIn = smsOptIn === false
    try {
      const result = await toggleCustomerSmsOptIn(customer.id, newOptIn)
      if ('error' in result) {
        toast.error(`Failed to update SMS settings: ${result.error}`)
        return
      }
      toast.success(`SMS ${newOptIn ? 'activated' : 'deactivated'} for customer`)
      setSmsOptIn(newOptIn)
    } finally {
      setTogglingSms(false)
    }
  }

  async function handleToggleWhatsApp() {
    setTogglingWhatsApp(true)
    const newOptIn = whatsApp.optIn !== true
    try {
      const result = await toggleCustomerWhatsAppOptIn(customer.id, newOptIn)
      if ('error' in result) {
        toast.error(`Failed to update WhatsApp settings: ${result.error}`)
        return
      }
      toast.success(`WhatsApp ${newOptIn ? 'activated' : 'deactivated'} for customer`)
      setWhatsApp((current) => ({
        optIn: newOptIn,
        status: newOptIn ? 'active' : 'opted_out',
        deliveryFailures: newOptIn ? 0 : current.deliveryFailures,
      }))
    } finally {
      setTogglingWhatsApp(false)
    }
  }

  const smsState = smsOptIn !== false ? 'active' : 'inactive'
  const whatsAppState = whatsApp.optIn === true ? 'active' : 'inactive'
  const emailMarketingOn = Boolean(emailBlock?.marketingOptIn && !emailBlock.marketingOptedOutAt)
  const emailMarketingLabel = emailMarketingOn
    ? 'Opted In'
    : emailBlock?.marketingOptedOutAt
      ? 'Unsubscribed'
      : 'Not Opted In'

  return (
    <Card>
      <CardHeader
        title="Contact Preferences"
        subtitle="Whether each way of reaching this customer is switched on, and how it is doing"
      />
      <div className="divide-y divide-border">
        <section aria-label="SMS" className="space-y-4 px-pad-card py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Icon name="message" size={20} className="text-text-subtle" />
              <Badge tone={CONTACT_CHANNEL_TONE[smsState]}>SMS {smsState === 'active' ? 'Active' : 'Inactive'}</Badge>
            </div>
            {canManageContactPreferences && (
              <Button
                onClick={handleToggleSms}
                loading={togglingSms}
                variant={smsOptIn !== false ? 'secondary' : 'primary'}
                size="sm"
              >
                {smsOptIn !== false ? 'Deactivate SMS' : 'Activate SMS'}
              </Button>
            )}
          </div>
          {customer.smsDeliveryFailures != null && customer.smsDeliveryFailures > 0 && (
            <p className="text-sm text-warning-fg">{customer.smsDeliveryFailures} failed deliveries</p>
          )}
          {smsStats && (
            <DescriptionList
              items={[
                { key: 'total', label: 'Total Messages', value: String(smsStats.totalMessages || 0) },
                { key: 'delivered', label: 'Delivered', value: String(smsStats.deliveredMessages || 0) },
                { key: 'failed', label: 'Failed', value: String(smsStats.failedMessages || 0) },
                { key: 'rate', label: 'Delivery Rate', value: `${smsStats.deliveryRate || 0}%` },
              ]}
            />
          )}
          {customer.smsDeactivationReason && (
            <Alert tone="danger" title="Auto-deactivated">
              {customer.smsDeactivationReason}
              {customer.lastSmsFailureReason && <p className="mt-1">Last error: {customer.lastSmsFailureReason}</p>}
            </Alert>
          )}
        </section>

        <section aria-label="WhatsApp" className="space-y-4 px-pad-card py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Icon name="message" size={20} className="text-text-subtle" />
              <Badge tone={CONTACT_CHANNEL_TONE[whatsAppState]}>
                WhatsApp {whatsAppState === 'active' ? 'Active' : 'Inactive'}
              </Badge>
            </div>
            {canManageWhatsAppOptIn && (
              <Button
                onClick={handleToggleWhatsApp}
                loading={togglingWhatsApp}
                variant={whatsApp.optIn === true ? 'secondary' : 'primary'}
                size="sm"
              >
                {whatsApp.optIn === true ? 'Deactivate WhatsApp' : 'Activate WhatsApp'}
              </Button>
            )}
          </div>
          <DescriptionList
            items={[
              { key: 'status', label: 'Status', value: whatsApp.status || 'unknown' },
              { key: 'failed', label: 'Failed', value: String(whatsApp.deliveryFailures || 0) },
              {
                key: 'last-success',
                label: 'Last success',
                value: customer.lastSuccessfulWhatsappAt ? formatLondonDateTime(customer.lastSuccessfulWhatsappAt) : 'Never',
              },
              {
                key: 'last-inbound',
                label: 'Last inbound',
                value: customer.lastWhatsappInboundAt ? formatLondonDateTime(customer.lastWhatsappInboundAt) : 'Never',
              },
            ]}
          />
          {customer.lastWhatsappFailureReason && (
            <p className="text-sm text-warning-fg">Last failure: {customer.lastWhatsappFailureReason}</p>
          )}
        </section>

        {/*
          Email has no on/off button here: a customer's marketing email choice is theirs, recorded
          when they opt in or unsubscribe, and nothing on this page writes it. Reading it needs
          customers view_contact_preferences, which the Deputy role does not hold: they are shown
          no email line, not a message that reads as a fault.
        */}
        {canViewContactPreferences && (
          <section aria-label="Email" className="space-y-3 px-pad-card py-4">
            <div className="flex items-center gap-3">
              <Icon name="mail" size={20} className="text-text-subtle" />
              {!customer.email ? (
                <Badge>No Email Address</Badge>
              ) : emailBlock ? (
                <Badge tone={emailMarketingOn ? 'success' : 'neutral'}>Marketing Email {emailMarketingLabel}</Badge>
              ) : (
                <span className="text-sm text-text-muted">Email status not available</span>
              )}
            </div>
            {customer.email && emailBlock && (
              <>
                <p className="text-sm text-text">
                  Delivery: <span className="font-medium">{emailBlock.emailStatus ?? 'unknown'}</span>
                  {emailBlock.deliveryFailures > 0
                    ? ` (${emailBlock.deliveryFailures} failed ${emailBlock.deliveryFailures === 1 ? 'send' : 'sends'})`
                    : ''}
                </p>
                {(emailBlock.suppressed || emailBlock.deactivatedAt) && (
                  <Alert tone="danger" size="sm">
                    Email to this address is blocked
                    {emailBlock.suppressionReason ? ` (${emailBlock.suppressionReason})` : ''}
                    {emailBlock.lastFailureReason ? `: ${emailBlock.lastFailureReason}` : '.'}
                  </Alert>
                )}
              </>
            )}
          </section>
        )}
      </div>
    </Card>
  )
}
