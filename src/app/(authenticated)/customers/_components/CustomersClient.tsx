'use client'

import { useCallback, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import type { Customer } from '@/types/database'
import { CustomerForm } from '@/components/features/customers/CustomerForm'
import { CustomerName } from '@/components/features/customers/CustomerName'
import { CustomerLabelDisplay } from '@/components/features/customers/CustomerLabelDisplay'
import { UpdateBookingContactsModal } from '@/components/features/customers/UpdateBookingContactsModal'
import type { BookingContactOffer } from '@/services/private-bookings/contact-sync'
import type { CustomerListResult, CustomerSmsFilter } from '@/app/actions/customers'
import {
  updateCustomer as updateCustomerAction,
  deleteCustomer as deleteCustomerAction,
} from '@/app/actions/customers'
import {
  PageLayout,
  Alert,
  Card,
  CardBody,
  Stat,
  StatGrid,
  Badge,
  Button,
  LinkButton,
  Avatar,
  Checkbox,
  SearchInput,
  Segmented,
  Empty,
  ConfirmDialog,
  IconButton,
  Modal,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TablePagination,
  Icon,
  toast,
} from '@/ds'
import { cn } from '@/lib/utils'
import { CUSTOMERS_NAV } from '../_shared/nav'
import { CONTACT_CHANNEL_TONE } from '../_shared/status-ui'
import { buildCustomerFormData, type CustomerFormValues } from '../_shared/customer-form-data'
import {
  buildCustomersListHref,
  customerDetailHref,
  type CustomersListState,
} from '../_shared/list-url'

/** The SMS filter above the list: every customer, or only those whose texts are on or off. */
const SMS_FILTER_OPTIONS: Array<{ id: CustomerSmsFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'SMS Active' },
  { id: 'deactivated', label: 'Deactivated' },
]

const EDIT_CUSTOMER_FORM_ID = 'customers-list-edit-customer'

const NO_SELECTION: ReadonlySet<string> = new Set()

function customerFullName(customer: Pick<Customer, 'first_name' | 'last_name'>): string {
  return [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || 'customer'
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface CustomersClientProps {
  /** The page of customers the server read for `listState`. */
  data: CustomerListResult
  /** Page, size, search and SMS filter, as read from the URL. */
  listState: CustomersListState
  canManageCustomers: boolean
  /** Delete anonymises the person, so it needs customers:delete (the server checks the same). */
  canDeleteCustomers?: boolean
  canSendBulkMessages: boolean
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * The customer list. The URL holds its state: every page, search and filter change is a
 * router.replace inside a transition, so the server reads the new page while the old rows stay
 * on screen, dimmed, instead of a spinner replacing the table. New and Import are their own
 * routes; Edit is a Modal, the same one the customer's own page uses.
 */
export default function CustomersClient({
  data,
  listState,
  canManageCustomers,
  canDeleteCustomers = false,
  canSendBulkMessages,
}: CustomersClientProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()

  const { customers, totalCount, customerPreferences, customerLabels, unreadCounts } = data
  const loadError = data.error ?? null
  const smsActiveCount = data.smsActiveCount ?? 0
  const smsDeactivatedCount = data.smsDeactivatedCount ?? 0
  const { page, pageSize, smsFilter } = listState

  // The search box commits a term after its debounce. The committed term is held here so the
  // box does not snap back while the server is still reading the new list; a change of URL from
  // elsewhere (the sidebar link, Back) resets it.
  const [searchTerm, setSearchTerm] = useState(listState.search)
  const [searchFromUrl, setSearchFromUrl] = useState(listState.search)
  if (searchFromUrl !== listState.search) {
    setSearchFromUrl(listState.search)
    setSearchTerm(listState.search)
  }

  // The current list's own URL: written on every change and carried to a customer's page as
  // returnTo, so its back button lands on the same search, filter and page.
  const currentHref = buildCustomersListHref(listState)

  // Selection belongs to the rows on screen. It is keyed by the view, so a new page, search or
  // filter starts with nothing selected rather than texting people staff can no longer see.
  const viewKey = currentHref
  const [selection, setSelection] = useState<{ key: string; ids: ReadonlySet<string> }>({
    key: viewKey,
    ids: NO_SELECTION,
  })
  const selected = selection.key === viewKey ? selection.ids : NO_SELECTION
  const visibleSelected = customers.filter((c) => selected.has(c.id))
  const allOnPageSelected = customers.length > 0 && visibleSelected.length === customers.length

  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null)
  const [savingCustomer, setSavingCustomer] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<Customer | null>(null)
  // BK-163: the upcoming hires still on a customer's old details, offered after an edit here.
  const [contactOffer, setContactOffer] = useState<{ customerId: string | null; offers: BookingContactOffer[] }>({
    customerId: null,
    offers: [],
  })

  const navigate = useCallback(
    (next: Partial<CustomersListState>) => {
      const href = buildCustomersListHref({ ...listState, ...next })
      startTransition(() => {
        router.replace(href, { scroll: false })
      })
    },
    [listState, router]
  )

  const refreshList = useCallback(() => {
    startTransition(() => {
      router.refresh()
    })
  }, [router])

  // Filter handlers
  const handleSearch = useCallback(
    (term: string) => {
      setSearchTerm(term)
      navigate({ search: term, page: 1 })
    },
    [navigate]
  )

  const handlePageChange = useCallback((nextPage: number) => navigate({ page: nextPage }), [navigate])

  const handleFilterChange = useCallback(
    (next: CustomerSmsFilter) => navigate({ smsFilter: next, page: 1 }),
    [navigate]
  )

  const totalPages = Math.ceil(totalCount / pageSize)

  // CRUD handlers
  const handleUpdateCustomer = useCallback(
    async (values: CustomerFormValues) => {
      if (!editingCustomer || !canManageCustomers) return
      setSavingCustomer(true)
      try {
        const result = await updateCustomerAction(editingCustomer.id, buildCustomerFormData(values))
        if ('error' in result && result.error) {
          toast.error(typeof result.error === 'string' ? result.error : 'Failed to update customer')
          return
        }
        toast.success('Customer updated')
        // BK-163: offer, here, to update the upcoming hires still on the old details.
        setContactOffer({
          customerId: editingCustomer.id,
          offers: 'privateBookingsWithOldContact' in result ? result.privateBookingsWithOldContact ?? [] : [],
        })
        setEditingCustomer(null)
        refreshList()
      } catch {
        toast.error('Failed to update customer')
      } finally {
        setSavingCustomer(false)
      }
    },
    [canManageCustomers, editingCustomer, refreshList]
  )

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return
    try {
      const result = await deleteCustomerAction(deleteTarget.id)
      if ('error' in result && result.error) throw new Error(result.error)
      // Some personal data could not be removed: say so, with what is left and how to finish it,
      // rather than report a clean delete (the record is hidden either way).
      if ('incomplete' in result && result.incomplete) {
        toast.error(`Customer deleted, but not everything was removed. ${result.message ?? ''}`.trim(), { duration: 15000 })
      } else {
        toast.success('Customer deleted. Their details are removed and their opt-outs kept.')
      }
      refreshList()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to delete customer')
    } finally {
      setDeleteTarget(null)
    }
  }, [deleteTarget, refreshList])

  const closeEdit = useCallback(() => {
    if (savingCustomer) return
    setEditingCustomer(null)
  }, [savingCustomer])

  // Selection
  const toggleSel = useCallback(
    (id: string) => {
      setSelection((prev) => {
        const next = new Set(prev.key === viewKey ? prev.ids : NO_SELECTION)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return { key: viewKey, ids: next }
      })
    },
    [viewKey]
  )

  const toggleAll = useCallback(() => {
    setSelection({
      key: viewKey,
      ids: allOnPageSelected ? NO_SELECTION : new Set(customers.map((c) => c.id)),
    })
  }, [allOnPageSelected, customers, viewKey])

  const openBulkSmsForSelected = useCallback(() => {
    if (visibleSelected.length === 0) return
    const params = new URLSearchParams()
    params.set('customerIds', visibleSelected.map((c) => c.id).join(','))
    router.push(`/messages/bulk?${params.toString()}`)
  }, [router, visibleSelected])

  const hasFilters = Boolean(listState.search) || smsFilter !== 'all'

  const rowActions = (customer: Customer) => {
    const name = customerFullName(customer)
    return (
      <div className="flex flex-shrink-0 items-center gap-1">
        <IconButton
          icon={<Icon name="edit" size={14} />}
          label={`Edit ${name}`}
          size="sm"
          onClick={() => setEditingCustomer(customer)}
        />
        {canDeleteCustomers && (
          <IconButton
            icon={<Icon name="trash" size={14} />}
            label={`Delete ${name}`}
            size="sm"
            variant="danger"
            onClick={() => setDeleteTarget(customer)}
          />
        )}
      </div>
    )
  }

  const preferenceBadges = (customerId: string) =>
    customerPreferences[customerId]?.slice(0, 2).map((pref) => (
      <Badge key={pref.category_id} tone="success">
        {pref.event_categories.name}
        {pref.times_attended > 1 && <span className="ml-0.5">x{pref.times_attended}</span>}
      </Badge>
    ))

  const morePreferences = (customerId: string) =>
    (customerPreferences[customerId]?.length ?? 0) > 2 ? (
      <span className="text-xs text-text-soft">+{customerPreferences[customerId].length - 2}</span>
    ) : null

  // CustomerLink (@/ds) is not used for the name: it cannot carry returnTo or the loyalty star
  // CustomerName draws, so the row keeps a plain Link to the same place.
  const nameLink = (customer: Customer, className: string) => (
    <Link href={customerDetailHref(customer.id, currentHref)} className={className}>
      <CustomerName customer={customer} />
    </Link>
  )

  return (
    <PageLayout
      title="Customers"
      // The count lives in the figures below, which are hidden after a failed read.
      subtitle="Customers: everyone who has booked or been added"
      navItems={CUSTOMERS_NAV}
      headerActions={
        canManageCustomers ? (
          <>
            <LinkButton href="/customers/import" variant="secondary" size="sm">
              Import Customers
            </LinkButton>
            <LinkButton href="/customers/new" variant="primary" size="sm" icon={<Icon name="plus" size={16} />}>
              New Customer
            </LinkButton>
          </>
        ) : undefined
      }
    >
      {/* The figures are zeros after a failed read, which would read as an empty database. */}
      {!loadError && (
        <StatGrid columns={4}>
          <Stat label="Total customers" value={totalCount.toLocaleString()} />
          <Stat label="SMS Active" value={smsActiveCount.toLocaleString()} />
          <Stat label="SMS Deactivated" value={smsDeactivatedCount.toLocaleString()} />
          <Stat label="This page" value={String(customers.length)} hint={`of ${totalCount}`} />
        </StatGrid>
      )}

      {/* Search and the SMS filter sit directly above the list they filter. */}
      <div className="flex flex-wrap items-end gap-3">
        <SearchInput
          value={searchTerm}
          onChange={handleSearch}
          debounceDelay={350}
          placeholder="Search by name, phone, or email..."
          aria-label="Search customers"
          className="w-full sm:w-80"
        />
        <Segmented
          aria-label="SMS status"
          options={SMS_FILTER_OPTIONS}
          value={smsFilter}
          onChange={(id) => handleFilterChange(id as CustomerSmsFilter)}
        />
        <div className="flex-1" />
        {visibleSelected.length > 0 ? (
          <div className="flex items-center gap-2">
            <span className="text-xs text-text-muted">{visibleSelected.length} selected on this page</span>
            {canSendBulkMessages && (
              <Button size="sm" icon={<Icon name="message" size={14} />} onClick={openBulkSmsForSelected}>
                SMS
              </Button>
            )}
          </div>
        ) : loadError ? null : (
          <span className="text-xs text-text-muted">
            {customers.length} of {totalCount.toLocaleString()}
          </span>
        )}
      </div>

      {loadError ? (
        <Alert tone="danger" title="Could not load customers">
          {loadError}
          <div className="mt-3">
            <Button variant="secondary" size="sm" onClick={refreshList} loading={isPending}>
              Try Again
            </Button>
          </div>
        </Alert>
      ) : (
        <Card padding="none">
          {/* While the next page is read the current rows stay, dimmed, so the table does not jump. */}
          <div
            aria-busy={isPending || undefined}
            className={cn('transition-opacity', isPending && 'pointer-events-none opacity-60')}
          >
            {customers.length === 0 ? (
              <CardBody>
                <Empty
                  size="sm"
                  title={hasFilters ? 'No customers match these filters' : 'No customers yet'}
                  description={
                    hasFilters
                      ? 'Try a different search or SMS filter, or add a new customer.'
                      : 'Customers appear here once they book or are added.'
                  }
                  action={
                    canManageCustomers ? (
                      <LinkButton href="/customers/new" size="sm">New Customer</LinkButton>
                    ) : undefined
                  }
                />
              </CardBody>
            ) : (
              <>
                {/* Desktop table (>=768px) */}
                <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-9">
                          <Checkbox
                            aria-label="Select all customers on this page"
                            touchTarget
                            checked={allOnPageSelected}
                            onChange={toggleAll}
                          />
                        </TableHead>
                        <TableHead>Customer</TableHead>
                        <TableHead>Labels</TableHead>
                        <TableHead>Preferences</TableHead>
                        <TableHead>Contact</TableHead>
                        {canManageCustomers && <TableHead className="w-20" />}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {customers.map((customer) => (
                        <TableRow key={customer.id}>
                          <TableCell>
                            <Checkbox
                              aria-label={`Select ${customerFullName(customer)}`}
                              touchTarget
                              checked={selected.has(customer.id)}
                              onChange={() => toggleSel(customer.id)}
                            />
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2.5">
                              <Avatar name={customerFullName(customer)} size="md" />
                              <div>
                                {nameLink(customer, 'text-ui font-semibold text-text-strong hover:text-primary')}
                                {unreadCounts[customer.id] > 0 && (
                                  <Badge tone="primary" className="ml-1.5">{unreadCounts[customer.id]}</Badge>
                                )}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell>
                            <CustomerLabelDisplay assignments={customerLabels[customer.id] || []} />
                          </TableCell>
                          <TableCell>
                            {customerPreferences[customer.id]?.length ? (
                              <div className="flex flex-wrap gap-1">
                                {preferenceBadges(customer.id)}
                                {morePreferences(customer.id)}
                              </div>
                            ) : (
                              <span className="text-xs text-text-soft">--</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="text-meta text-text-muted">
                              {customer.mobile_number || '--'}
                              {customer.email && <div>{customer.email}</div>}
                            </div>
                            {customer.sms_opt_in === false && <Badge tone={CONTACT_CHANNEL_TONE.inactive}>SMS off</Badge>}
                          </TableCell>
                          {canManageCustomers && <TableCell>{rowActions(customer)}</TableCell>}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                {/* Mobile cards (<768px): stacked version of the list table */}
                <div className="divide-y divide-border md:hidden">
                  {customers.map((customer) => (
                    <div key={customer.id} className="flex gap-3.5 p-3">
                      <Checkbox
                        aria-label={`Select ${customerFullName(customer)}`}
                        touchTarget
                        checked={selected.has(customer.id)}
                        onChange={() => toggleSel(customer.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start gap-2.5">
                          <Avatar name={customerFullName(customer)} size="md" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {nameLink(customer, 'text-sm font-semibold text-text-strong hover:text-primary')}
                              {unreadCounts[customer.id] > 0 && (
                                <Badge tone="primary">{unreadCounts[customer.id]}</Badge>
                              )}
                            </div>
                            <div className="mt-0.5 text-xs text-text-muted">{customer.mobile_number || '--'}</div>
                            {customer.email && (
                              <div className="text-xs text-text-muted break-all">{customer.email}</div>
                            )}
                            {customer.sms_opt_in === false && (
                              <Badge tone={CONTACT_CHANNEL_TONE.inactive} className="mt-1">SMS off</Badge>
                            )}
                          </div>
                          {canManageCustomers && rowActions(customer)}
                        </div>

                        {customerLabels[customer.id]?.length || customerPreferences[customer.id]?.length ? (
                          <div className="mt-2 flex flex-wrap gap-1">
                            <CustomerLabelDisplay assignments={customerLabels[customer.id] || []} />
                            {preferenceBadges(customer.id)}
                            {morePreferences(customer.id)}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {totalPages > 1 && (
              <TablePagination
                page={page}
                totalPages={totalPages}
                totalItems={totalCount}
                pageSize={pageSize}
                onPageChange={handlePageChange}
              />
            )}
          </div>
        </Card>
      )}

      <Modal
        open={editingCustomer !== null}
        onClose={closeEdit}
        title="Edit Customer"
        footer={
          <>
            <Button variant="secondary" type="button" onClick={closeEdit} disabled={savingCustomer}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form={EDIT_CUSTOMER_FORM_ID} loading={savingCustomer}>
              Save Changes
            </Button>
          </>
        }
      >
        {editingCustomer && (
          <CustomerForm
            key={editingCustomer.id}
            formId={EDIT_CUSTOMER_FORM_ID}
            customer={editingCustomer}
            onSubmit={handleUpdateCustomer}
            onCancel={closeEdit}
          />
        )}
      </Modal>

      {/* Delete confirmation.
          deleteCustomer anonymises the record through the shared erasure path and refuses while
          the customer has bookings coming up (BK-161), so the copy describes exactly that. */}
      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="Delete Customer"
        message={
          deleteTarget ? (
            // ConfirmDialog renders a node message inside a <div>, so it may hold paragraphs.
            <div className="space-y-2">
              <p>
                Delete {deleteTarget.first_name}
                {deleteTarget.last_name ? ` ${deleteTarget.last_name}` : ''}? Their name, phone number,
                email and notes are removed, and the wording of their messages is cleared. Their past
                bookings stay, without their details, so totals and history still add up.
              </p>
              <p>
                Any opt-outs they gave are kept, so if they book again they start opted out. A customer
                with bookings coming up cannot be deleted until those are cancelled or moved.
              </p>
              <p className="font-medium">This cannot be undone.</p>
            </div>
          ) : (
            ''
          )
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={confirmDelete}
      />
      <UpdateBookingContactsModal
        customerId={contactOffer.customerId}
        offers={contactOffer.offers}
        onClose={() => setContactOffer({ customerId: null, offers: [] })}
      />
    </PageLayout>
  )
}
