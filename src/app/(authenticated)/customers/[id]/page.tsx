import { Suspense } from 'react'
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { Alert, Card, CardHeader, PageLayout, PageLoading } from '@/ds'
import { checkUserPermission } from '@/app/actions/rbac'
import { CUSTOMERS_BACK_LABEL } from '../_shared/nav'
import { BOOKINGS_PER_TYPE, loadCustomerDetail } from './_lib/load-customer-detail'
import { buildUnifiedBookings, computeBookingInsights } from './_lib/booking-rows'
import { safeCustomersReturnTo } from './_lib/return-to'
import { BOOKING_SOURCES, type BookingLoadSummary, type CustomerPagePermissions } from './_lib/types'
import { BookingHistoryCard } from './_components/BookingHistoryCard'
import { ConsentAuditCard } from './_components/ConsentAuditCard'
import { ContactPreferencesCard } from './_components/ContactPreferencesCard'
import { CustomerDetailsCard } from './_components/CustomerDetailsCard'
import { CustomerHeaderActions } from './_components/CustomerHeaderActions'
import { CustomerMessagesSection } from './_components/CustomerMessagesSection'
import { CustomerNotesCard } from './_components/CustomerNotesCard'
import { GuestInsights } from './_components/GuestInsights'

interface CustomerPageProps {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

/** Every permission the page uses, checked together (each check is cached for the request). */
async function loadPermissions(): Promise<{ canView: boolean; permissions: CustomerPagePermissions }> {
  const [
    canView,
    canEdit,
    canManage,
    canDelete,
    canManageContactPreferences,
    canManageWhatsAppOptIn,
    canViewContactPreferences,
    canViewMessages,
    canViewConsentAudit,
    canExportConsentAudit,
    canSendTransactional,
    canManageMessages,
  ] = await Promise.all([
    checkUserPermission('customers', 'view'),
    checkUserPermission('customers', 'edit'),
    checkUserPermission('customers', 'manage'),
    checkUserPermission('customers', 'delete'),
    checkUserPermission('customers', 'manage_contact_preferences'),
    checkUserPermission('customers', 'manage_whatsapp_opt_in'),
    checkUserPermission('customers', 'view_contact_preferences'),
    checkUserPermission('messages', 'view'),
    checkUserPermission('messages', 'view_consent_audit'),
    checkUserPermission('messages', 'export_consent_audit'),
    checkUserPermission('messages', 'send_transactional'),
    checkUserPermission('messages', 'manage'),
  ])

  return {
    canView,
    permissions: {
      canManageCustomers: canManage,
      canEditLabels: canEdit || canManage,
      canDeleteCustomers: canDelete,
      canManageContactPreferences,
      canManageWhatsAppOptIn,
      canViewContactPreferences,
      canViewMessages,
      canMarkMessagesRead: canViewMessages && (canManageMessages || canSendTransactional),
      canViewConsentAudit,
      canExportConsentAudit,
      canEmailCustomer: canSendTransactional || canManageMessages,
    },
  }
}

/** What the booking list and insights leave out when each type is cut to its latest bookings. */
function partialBookingsNote(load: BookingLoadSummary): string | null {
  if (load.showingAll) return null
  const cut = BOOKING_SOURCES.some((source) => {
    const total = load.total[source]
    return total != null && total > load.loaded[source]
  })
  if (!cut) return null
  return `Showing the ${BOOKINGS_PER_TYPE} most recent bookings of each type; the figures cover these only.`
}

function withSearch(path: string, params: Record<string, string | null>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value)
  }
  const query = search.toString()
  return query ? `${path}?${query}` : path
}

export default async function CustomerPage({ params, searchParams }: CustomerPageProps) {
  const [{ id: customerId }, search] = await Promise.all([params, searchParams])
  if (!customerId) notFound()

  const { canView, permissions } = await loadPermissions()
  if (!canView) redirect('/unauthorized')

  const showAllBookings = search.bookings === 'all'
  const backHref = safeCustomersReturnTo(search.returnTo)
  const returnTo = backHref === '/customers' ? null : backHref

  const data = await loadCustomerDetail(customerId, { permissions, showAllBookings })
  if (!data) notFound()

  const { customer } = data
  const customerName = `${customer.firstName} ${customer.lastName || ''}`.trim()
  const rows = buildUnifiedBookings(data.bookings)
  const insights = computeBookingInsights(data.bookings, rows, data.categoryPreferences)
  const partialNote = partialBookingsNote(data.bookingLoad)
  const pagePath = `/customers/${customer.id}`
  const toggleLink = showAllBookings
    ? { href: withSearch(pagePath, { returnTo }), label: 'Show Recent Bookings' }
    : partialNote
      ? { href: withSearch(pagePath, { bookings: 'all', returnTo }), label: 'Show All Bookings' }
      : null

  const messagesCard = permissions.canViewMessages ? (
    <Suspense
      fallback={
        <Card>
          <CardHeader title="Messages" />
          <PageLoading inline label="Loading messages" className="py-12" />
        </Card>
      }
    >
      <CustomerMessagesSection
        customerId={customer.id}
        customerName={customerName}
        canReply={customer.smsOptIn !== false}
        canMarkRead={permissions.canMarkMessagesRead}
      />
    </Suspense>
  ) : null

  return (
    <PageLayout
      title={customerName || 'Customer'}
      subtitle={customer.mobileNumber || 'No mobile number'}
      // A customer's page is a child page: the back button, not the Customers tab row.
      backButton={{ label: CUSTOMERS_BACK_LABEL, href: backHref }}
      headerActions={
        <CustomerHeaderActions
          customerId={customer.id}
          customerName={customerName}
          email={customer.email}
          canEmailCustomer={permissions.canEmailCustomer}
          canMergeCustomers={permissions.canDeleteCustomers}
          canDeleteCustomers={permissions.canDeleteCustomers}
          canClearEmailBlock={permissions.canManageContactPreferences}
        />
      }
    >
      {data.mergedInto ? (
        <Alert tone="info" title={`Merged into ${data.mergedInto.name}`}>
          This record was merged into another customer, which now holds their bookings and messages.{' '}
          <Link href={`/customers/${data.mergedInto.id}`} className="font-medium text-primary hover:underline">
            Open {data.mergedInto.name}
          </Link>
        </Alert>
      ) : null}

      {/*
        Details and notes come first in the markup so that on a phone they sit above the message
        thread. From xl up the thread takes the left two columns and both side blocks stack in the
        third. Each grid item carries min-w-0: without it a long email address widens the single
        phone column past the screen. Without messages view there is no thread, and the two side
        blocks sit side by side.
      */}
      <div className={messagesCard ? 'grid gap-6 xl:grid-cols-3' : 'grid gap-6 lg:grid-cols-2'}>
        <div className={messagesCard ? 'min-w-0 space-y-6 xl:col-start-3 xl:row-start-1' : 'min-w-0 space-y-6'}>
          <CustomerDetailsCard
            customer={customer}
            customerName={customerName}
            canManageCustomers={permissions.canManageCustomers}
            canEditLabels={permissions.canEditLabels}
            labelAssignments={data.labelAssignments}
            availableLabels={data.availableLabels}
            labelsError={data.labelsError}
          />
          {permissions.canManageCustomers && (
            <CustomerNotesCard customerId={customer.id} notes={customer.internalNotes} />
          )}
        </div>

        {messagesCard ? (
          <div className="min-w-0 xl:col-span-2 xl:col-start-1 xl:row-span-2 xl:row-start-1">{messagesCard}</div>
        ) : null}

        <div className={messagesCard ? 'min-w-0 space-y-6 xl:col-start-3 xl:row-start-2' : 'min-w-0 space-y-6'}>
          <ContactPreferencesCard
            customer={customer}
            smsStats={data.smsStats}
            emailBlock={data.emailBlock}
            canManageContactPreferences={permissions.canManageContactPreferences}
            canManageWhatsAppOptIn={permissions.canManageWhatsAppOptIn}
            canViewContactPreferences={permissions.canViewContactPreferences}
          />
          {permissions.canViewConsentAudit && (
            <ConsentAuditCard
              customerId={customer.id}
              entries={data.consentAudit}
              error={data.consentAuditError}
              canExport={permissions.canExportConsentAudit}
            />
          )}
        </div>
      </div>

      <GuestInsights insights={insights} categoryPreferences={data.categoryPreferences} partialNote={partialNote} />

      <BookingHistoryCard
        rows={rows}
        loadErrors={data.bookingLoad.errors}
        partialNote={partialNote}
        toggleLink={toggleLink}
      />
    </PageLayout>
  )
}
