'use client'

import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { Fragment, useCallback, useMemo, useState, useTransition } from 'react'

import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DescriptionList,
  type DescriptionListItem,
  Empty,
  Field,
  Icon,
  IconButton,
  Input,
  LinkButton,
  Modal,
  PageLayout,
  PageLoading,
  RowActions,
  SearchInput,
  Select,
  SubHeading,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TablePagination,
  TableRow,
  toast,
} from '@/ds'
import {
  getBusinessContactEngagement,
  resubscribeBusinessContact,
  unsubscribeBusinessContact,
  updateBusinessContact,
} from '@/app/actions/marketing-contacts'
import type {
  BusinessContact,
  BusinessContactEngagement,
  BusinessContactWithClicks,
  EligibilityStatus,
  MarketingClusterCount,
  MarketingStatus,
  MarketingTagCount,
} from '@/types/marketing'

import {
  EligibilityBadge,
  MarketingStatusBadge,
  formatDateOnlyInLondon,
  formatDateTimeInLondon,
} from '../_shared/marketing-ui'
import { marketingLayout } from '../_shared/nav'
import { suggestSubscriberType } from '@/lib/email/marketing/subscriber-type'
import { parseTagList, tagsError } from './contact-email'
import { TagsField } from './TagsField'

// The dialogs load when first opened, so papaparse and the review copy stay out of the
// contacts page's first load.
const AddContactModal = dynamic(() => import('./AddContactModal').then((mod) => mod.AddContactModal), {
  ssr: false,
})
const EligibilityModal = dynamic(
  () => import('./EligibilityModal').then((mod) => mod.EligibilityModal),
  { ssr: false },
)
const ImportModal = dynamic(() => import('./ImportModal').then((mod) => mod.ImportModal), {
  ssr: false,
})

export interface ContactFilters {
  search: string
  tag: string
  cluster: string
  eligibility: string
  status: string
}

interface ContactsClientProps {
  initialContacts: BusinessContactWithClicks[]
  initialTotal: number
  initialPage: number
  pageSize: number
  initialFilters: ContactFilters
  tags: MarketingTagCount[]
  clusters: MarketingClusterCount[]
  pendingReviewCount: number
  canEdit: boolean
  canCreate: boolean
  /** Whether the Settings tab shows (marketing:manage, the permission its page checks). */
  canManageSettings: boolean
}

/** Loaded on demand when a row is opened, so the list itself stays one query per page. */
type EngagementState =
  | { status: 'loading' }
  | { status: 'ready'; data: BusinessContactEngagement }
  | { status: 'error'; message: string }

/** Number of columns in the contacts table, so the expanded panel spans all of them. */
const CONTACT_TABLE_COLUMNS = 10

const ELIGIBILITY_OPTIONS = [
  { value: '', label: 'Any eligibility' },
  { value: 'pending_review', label: 'Waiting for review' },
  { value: 'eligible', label: 'Eligible' },
  { value: 'excluded', label: 'Excluded' },
]

const STATUS_OPTIONS = [
  { value: '', label: 'Any marketing status' },
  { value: 'subscribed', label: 'Subscribed' },
  { value: 'unsubscribed', label: 'Unsubscribed' },
  { value: 'bounced', label: 'Bounced' },
  { value: 'complained', label: 'Complained' },
]

function buildHref(filters: ContactFilters, page: number): string {
  const params = new URLSearchParams()
  if (filters.search) params.set('search', filters.search)
  if (filters.tag) params.set('tag', filters.tag)
  if (filters.cluster) params.set('cluster', filters.cluster)
  if (filters.eligibility) params.set('eligibility', filters.eligibility)
  if (filters.status) params.set('status', filters.status)
  if (page > 1) params.set('page', String(page))
  const qs = params.toString()
  return qs ? `/marketing/contacts?${qs}` : '/marketing/contacts'
}

export function ContactsClient({
  initialContacts,
  initialTotal,
  initialPage,
  pageSize,
  initialFilters,
  tags,
  clusters,
  pendingReviewCount,
  canEdit,
  canCreate,
  canManageSettings,
}: ContactsClientProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()

  const [filters, setFilters] = useState<ContactFilters>(initialFilters)
  const [eligibilityTarget, setEligibilityTarget] = useState<BusinessContact[] | null>(null)
  const [editTarget, setEditTarget] = useState<BusinessContact | null>(null)
  const [unsubscribeTarget, setUnsubscribeTarget] = useState<BusinessContact | null>(null)
  const [resubscribeTarget, setResubscribeTarget] = useState<BusinessContact | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [engagement, setEngagement] = useState<Record<string, EngagementState>>({})

  // The URL is the source of truth for the filters and the page. When it changes underneath
  // this component (back and forward, the "Review Them" link, a pager click), the controls
  // follow it, and the selection and open row are dropped: they belonged to the old list and
  // would otherwise act on contacts nobody can see. Adjusted during render rather than in an
  // effect, so the stale controls never paint.
  const viewKey = `${JSON.stringify(initialFilters)}|${initialPage}`
  const [syncedViewKey, setSyncedViewKey] = useState(viewKey)
  if (syncedViewKey !== viewKey) {
    setSyncedViewKey(viewKey)
    setFilters((prev) => ({
      ...initialFilters,
      // The server trims the search. Keep a trailing space someone is still typing.
      search: prev.search.trim() === initialFilters.search ? prev.search : initialFilters.search,
    }))
    setSelectedIds(new Set())
    setExpandedId(null)
  }

  /**
   * Opens one row at a time and fetches its engagement the first time it is opened.
   *
   * Loaded here rather than with the list because it costs several queries per contact, and
   * the answer only matters for the one row someone is actually looking at. A failed load is
   * not cached, so closing and reopening retries.
   */
  async function toggleExpanded(contactId: string) {
    const next = expandedId === contactId ? null : contactId
    setExpandedId(next)
    if (next === null) return

    const existing = engagement[contactId]
    if (existing && existing.status !== 'error') return

    setEngagement((prev) => ({ ...prev, [contactId]: { status: 'loading' } }))
    const result = await getBusinessContactEngagement(contactId)
    setEngagement((prev) => ({
      ...prev,
      [contactId]: result.data
        ? { status: 'ready', data: result.data }
        : { status: 'error', message: result.error ?? 'Could not load engagement' },
    }))
  }

  const allOnPageSelected =
    initialContacts.length > 0 && initialContacts.every((contact) => selectedIds.has(contact.id))

  function toggleAllOnPage() {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allOnPageSelected) {
        initialContacts.forEach((contact) => next.delete(contact.id))
      } else {
        initialContacts.forEach((contact) => next.add(contact.id))
      }
      return next
    })
  }

  function toggleOne(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectedContacts = initialContacts.filter((contact) => selectedIds.has(contact.id))

  // A suggestion, never a decision. It exists so reviewing a long list is a matter of
  // confirming rather than typing, and it only ever proposes 'corporate' where the evidence
  // is an incorporation suffix or a public body.
  const suggestions = new Map(
    initialContacts.map((contact) => [
      contact.id,
      suggestSubscriberType({
        companyName: contact.companyName,
        email: contact.email,
        isFreemail: contact.isFreemail,
      }),
    ]),
  )

  const clearCorporate = initialContacts.filter(
    (contact) =>
      contact.eligibilityStatus === 'pending_review' &&
      suggestions.get(contact.id)?.suggestion === 'corporate' &&
      suggestions.get(contact.id)?.confidence === 'high',
  )

  function selectClearCorporate() {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      clearCorporate.forEach((contact) => next.add(contact.id))
      return next
    })
  }

  const totalPages = Math.max(1, Math.ceil(initialTotal / pageSize))

  const applyFilters = useCallback(
    (next: ContactFilters) => {
      setFilters(next)
      startTransition(() => {
        router.push(buildHref(next, 1))
      })
    },
    [router],
  )

  const goToPage = useCallback(
    (page: number) => {
      startTransition(() => {
        router.push(buildHref(filters, page))
      })
    },
    [filters, router],
  )

  /**
   * Re-reads the page after a change. Cached engagement is dropped too: an edit, an
   * unsubscribe or an eligibility change can alter what a contact's panel should say.
   */
  const refresh = useCallback(() => {
    setEngagement({})
    setExpandedId(null)
    startTransition(() => {
      router.refresh()
    })
  }, [router])

  const tagOptions = useMemo(
    () => [
      { value: '', label: 'Any tag' },
      ...tags.map((tag) => ({ value: tag.tag, label: `${tag.tag} (${tag.count})` })),
    ],
    [tags],
  )

  // Only clusters that actually have contacts are offered. Most of the list has none, so a
  // full list of possible labels would mostly be dead ends.
  const clusterOptions = useMemo(
    () => [
      { value: '', label: 'Any area' },
      ...clusters.map((entry) => ({
        value: entry.cluster,
        label: `${entry.cluster} (${entry.count})`,
      })),
    ],
    [clusters],
  )

  const hasFilters = Boolean(
    filters.search || filters.tag || filters.cluster || filters.eligibility || filters.status,
  )

  async function handleUnsubscribe(contact: BusinessContact) {
    const result = await unsubscribeBusinessContact(contact.id, {
      reason: 'manual',
      source: 'marketing_contacts_ui',
    })
    if (result.error) {
      toast.error(result.error)
      return
    }
    toast.success(`${contact.email} will no longer receive marketing email.`)
    refresh()
  }

  async function handleResubscribe(contact: BusinessContact) {
    const result = await resubscribeBusinessContact(contact.id, {
      note: 'Resubscribed by a member of staff after the contact asked to be added back.',
    })
    if (result.error) {
      toast.error(result.error)
      return
    }
    toast.success(`${contact.email} is subscribed again.`)
    refresh()
  }

  return (
    <PageLayout
      {...marketingLayout('contacts', { canManageSettings })}
      headerActions={
        canCreate ? (
          <>
            <Button variant="secondary" size="sm" onClick={() => setImportOpen(true)}>
              Import Contacts
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Icon name="plus" size={16} />}
              onClick={() => setAddOpen(true)}
            >
              New Contact
            </Button>
          </>
        ) : undefined
      }
    >
        {pendingReviewCount > 0 && (
          <Alert tone="warning" title="Eligibility review needed">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <p className="min-w-0">
                {pendingReviewCount === 1
                  ? '1 contact is waiting for eligibility review. It cannot be emailed until someone reviews it.'
                  : `${pendingReviewCount} contacts are waiting for eligibility review. They cannot be emailed until someone reviews them.`}
              </p>
              <LinkButton
                href="/marketing/contacts?eligibility=pending_review"
                variant="secondary"
                size="sm"
              >
                Review Them
              </LinkButton>
            </div>
          </Alert>
        )}

        {/* Filters sit directly above the list they filter. */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-end gap-3">
            {/* SearchInput fires `onChange ?? onSearch`, never both, so the search handler
                goes on onChange. debounceDelay makes it hold a draft while typing. */}
            <Field label="Search" className="w-full sm:w-72">
              <SearchInput
                value={filters.search}
                debounceDelay={400}
                onChange={(value) => applyFilters({ ...filters, search: value })}
                placeholder="Name, email or company"
              />
            </Field>
            <div className="w-full sm:w-48">
              <Select
                label="Tag"
                options={tagOptions}
                value={filters.tag}
                onChange={(event) => applyFilters({ ...filters, tag: event.target.value })}
                fullWidth
              />
            </div>
            <div className="w-full sm:w-48">
              <Select
                label="Area"
                options={clusterOptions}
                value={filters.cluster}
                onChange={(event) => applyFilters({ ...filters, cluster: event.target.value })}
                fullWidth
              />
            </div>
            <div className="w-full sm:w-48">
              <Select
                label="Eligibility"
                options={ELIGIBILITY_OPTIONS}
                value={filters.eligibility}
                onChange={(event) => applyFilters({ ...filters, eligibility: event.target.value })}
                fullWidth
              />
            </div>
            <div className="w-full sm:w-48">
              <Select
                label="Marketing status"
                options={STATUS_OPTIONS}
                value={filters.status}
                onChange={(event) => applyFilters({ ...filters, status: event.target.value })}
                fullWidth
              />
            </div>
            {hasFilters && (
              <Button
                variant="secondary"
                onClick={() =>
                  applyFilters({ search: '', tag: '', cluster: '', eligibility: '', status: '' })
                }
              >
                Reset
              </Button>
            )}
          </div>
          {filters.cluster && (
            <p className="text-sm text-text-muted">
              Areas group businesses into a walkable round, so this is the list for one morning
              of visits.
            </p>
          )}
        </div>

        <Card padding="none">
          {initialContacts.length === 0 ? (
            <Empty
              size="sm"
              icon="users"
              title={hasFilters ? 'No contacts match these filters' : 'No contacts yet'}
              description={
                hasFilters
                  ? 'Try a wider search, or clear the filters to see everyone.'
                  : 'Add a business contact, or import a CSV of them, to get started. Everyone arrives waiting for eligibility review, and nobody can be emailed until that review is done.'
              }
              action={
                canCreate && !hasFilters ? (
                  <Button variant="primary" size="sm" onClick={() => setImportOpen(true)}>
                    Import Contacts
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              {clearCorporate.length > 0 && (
                <div className="flex flex-col gap-2 border-b border-border px-pad-card py-3 sm:flex-row sm:items-center sm:justify-between">
                  <p className="min-w-0 text-sm text-text">
                    {clearCorporate.length} on this page look like limited companies or public
                    bodies, which can be emailed without asking first. You still confirm them.
                  </p>
                  <Button size="sm" variant="secondary" onClick={selectClearCorporate}>
                    Select Those {clearCorporate.length}
                  </Button>
                </div>
              )}

              {selectedContacts.length > 0 && (
                <div className="flex flex-col gap-2 border-b border-border bg-surface-2 px-pad-card py-3 sm:flex-row sm:items-center sm:justify-between">
                  <p className="min-w-0 text-sm text-text">
                    {selectedContacts.length} selected on this page
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setSelectedIds(new Set())}>
                      Clear Selection
                    </Button>
                    <Button size="sm" variant="primary" onClick={() => setEligibilityTarget(selectedContacts)}>
                      Set Eligibility Together
                    </Button>
                  </div>
                </div>
              )}

              {/* While the next page or filter loads, the current rows dim in place rather
                  than a spinner appearing under a long table where nobody sees it. */}
              <div
                aria-busy={isPending}
                className={isPending ? 'pointer-events-none opacity-60 transition-opacity' : 'transition-opacity'}
              >
              <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        <Checkbox
                          aria-label="Select all contacts on this page"
                          checked={allOnPageSelected}
                          onChange={toggleAllOnPage}
                        />
                      </TableHead>
                      <TableHead>
                        <span className="sr-only">Show details</span>
                      </TableHead>
                      <TableHead>Company</TableHead>
                      <TableHead>Contact</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead>Tags</TableHead>
                      <TableHead align="right">Clicks</TableHead>
                      <TableHead>Eligibility</TableHead>
                      <TableHead>Marketing</TableHead>
                      <TableHead align="right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {initialContacts.map((contact) => (
                      <Fragment key={contact.id}>
                      <TableRow>
                        <TableCell>
                          <Checkbox
                            aria-label={`Select ${contact.email}`}
                            checked={selectedIds.has(contact.id)}
                            onChange={() => toggleOne(contact.id)}
                          />
                        </TableCell>
                        <TableCell>
                          {/* Its own control rather than a clickable row: the row already
                              carries a checkbox and four buttons, and on an iPad a row-wide
                              tap target swallows all of them. */}
                          <IconButton
                            type="button"
                            variant="ghost"
                            aria-expanded={expandedId === contact.id}
                            label={
                              expandedId === contact.id
                                ? `Hide details for ${contact.email}`
                                : `Show details for ${contact.email}`
                            }
                            icon={
                              <Icon
                                name={expandedId === contact.id ? 'chevronDown' : 'chevronRight'}
                                size={18}
                              />
                            }
                            // Inset ring: the table scrolls sideways and would clip an outer one.
                            className="h-11 w-11 text-text-muted hover:text-text focus-visible:shadow-ring-inset"
                            onClick={() => toggleExpanded(contact.id)}
                          />
                        </TableCell>
                        <TableCell>
                          <span className="font-medium text-text">
                            {contact.companyName || 'Not given'}
                          </span>
                          {contact.jobTitle && (
                            <div className="text-xs text-text-muted">{contact.jobTitle}</div>
                          )}
                        </TableCell>
                        <TableCell>{contact.contactName || 'Not given'}</TableCell>
                        <TableCell>
                          <span className="break-all">{contact.email}</span>
                          {contact.isFreemail && (
                            <div className="mt-1">
                              <Badge tone="neutral">Free-mail address</Badge>
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          {contact.tags.length === 0 ? (
                            <span className="text-text-muted">None</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {contact.tags.map((tag) => (
                                <Badge key={tag} tone="info">
                                  {tag}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </TableCell>
                        <TableCell align="right">
                          {contact.clicks > 0 ? (
                            <span className="font-medium text-text">{contact.clicks}</span>
                          ) : (
                            <span className="text-text-muted">-</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <EligibilityBadge status={contact.eligibilityStatus} />
                          {contact.eligibilityReviewedAt && (
                            <div className="mt-1 text-xs text-text-muted">
                              Reviewed {formatDateOnlyInLondon(contact.eligibilityReviewedAt)}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          <MarketingStatusBadge status={contact.marketingStatus} />
                        </TableCell>
                        <TableCell align="right">
                          {canEdit && (
                            <RowActions
                              label={`Actions for ${contact.email}`}
                              actions={[
                                {
                                  key: 'edit',
                                  label: 'Edit',
                                  icon: <Icon name="edit" size={16} />,
                                  onSelect: () => setEditTarget(contact),
                                },
                                {
                                  key: 'eligibility',
                                  label: 'Set Eligibility',
                                  icon: <Icon name="shieldCheck" size={16} />,
                                  onSelect: () => setEligibilityTarget([contact]),
                                },
                                contact.marketingStatus === 'subscribed'
                                  ? {
                                      key: 'unsubscribe',
                                      label: 'Unsubscribe',
                                      icon: <Icon name="userMinus" size={16} />,
                                      tone: 'danger',
                                      onSelect: () => setUnsubscribeTarget(contact),
                                    }
                                  : {
                                      key: 'resubscribe',
                                      label: 'Resubscribe',
                                      icon: <Icon name="userPlus" size={16} />,
                                      onSelect: () => setResubscribeTarget(contact),
                                    },
                              ]}
                            />
                          )}
                        </TableCell>
                      </TableRow>

                      {expandedId === contact.id && (
                        <TableRow>
                          <TableCell
                            colSpan={CONTACT_TABLE_COLUMNS}
                            className="whitespace-normal bg-surface-2 align-top"
                          >
                            <ContactDetailPanel
                              contact={contact}
                              engagement={engagement[contact.id]}
                            />
                          </TableCell>
                        </TableRow>
                      )}
                      </Fragment>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {totalPages > 1 && (
                <TablePagination
                  page={initialPage}
                  totalPages={totalPages}
                  onPageChange={goToPage}
                  pageSize={pageSize}
                  totalItems={initialTotal}
                />
              )}
            </>
          )}
        </Card>

        {isPending && (
          <p role="status" className="sr-only">
            Updating the list
          </p>
        )}

        {/* No link to Settings: it is a tab in the row above. That tab only shows with
            marketing:manage, so only those users are pointed at it (as on the Campaigns tab). */}
        <p className="text-sm text-text-muted">
          Contacts are business addresses only.{' '}
          {canManageSettings
            ? 'Sending is controlled in the Settings tab.'
            : 'Sending is controlled by whoever manages marketing settings.'}
        </p>

      {eligibilityTarget && eligibilityTarget.length > 0 && (
        <EligibilityModal
          contacts={eligibilityTarget}
          onClose={() => setEligibilityTarget(null)}
          onSaved={() => {
            setEligibilityTarget(null)
            setSelectedIds(new Set())
            refresh()
          }}
        />
      )}

      {editTarget && (
        <EditContactModal
          contact={editTarget}
          knownTags={tags}
          onClose={() => setEditTarget(null)}
          onSaved={() => {
            setEditTarget(null)
            refresh()
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(unsubscribeTarget)}
        onClose={() => setUnsubscribeTarget(null)}
        onConfirm={async () => {
          if (unsubscribeTarget) await handleUnsubscribe(unsubscribeTarget)
          setUnsubscribeTarget(null)
        }}
        title="Unsubscribe Contact"
        message={
          <span>
            Stop marketing email to {unsubscribeTarget?.email}? They will be added to the
            do-not-contact list. That record outlives the contact, so a future import cannot bring
            them back by accident. Booking confirmations and reminders still send.
          </span>
        }
        confirmLabel="Unsubscribe"
        // Danger, as on the Campaigns tab's Unsubscribe an Email Address card: it stops email
        // and records an objection, and only a resubscribe the contact asked for undoes it.
        tone="danger"
      />

      <ConfirmDialog
        open={Boolean(resubscribeTarget)}
        onClose={() => setResubscribeTarget(null)}
        onConfirm={async () => {
          if (resubscribeTarget) await handleResubscribe(resubscribeTarget)
          setResubscribeTarget(null)
        }}
        title="Resubscribe Contact"
        message={
          <span>
            Add {resubscribeTarget?.email} back to marketing email? Only do this if they have
            asked to hear from us again. Their objection will be removed from the do-not-contact
            list.
          </span>
        }
        confirmLabel="Resubscribe"
        tone="primary"
      />

      {addOpen && (
        <AddContactModal
          knownTags={tags}
          onClose={() => setAddOpen(false)}
          onAdded={() => {
            setAddOpen(false)
            refresh()
          }}
        />
      )}

      {importOpen && (
        <ImportModal
          onClose={() => setImportOpen(false)}
          onImported={() => {
            setImportOpen(false)
            refresh()
          }}
        />
      )}
    </PageLayout>
  )
}

/** The facts that have a value, as DescriptionList items. Empty facts are left out. */
function facts(
  entries: Array<{ key: string; label: string; value: string | null; note?: string; span?: 1 | 2 | 3 }>,
): DescriptionListItem[] {
  return entries
    .filter((entry) => Boolean(entry.value))
    .map((entry) => ({
      key: entry.key,
      label: entry.label,
      span: entry.span,
      value: entry.note ? (
        <>
          {entry.value}
          <span className="mt-1 block text-xs text-text-muted">{entry.note}</span>
        </>
      ) : (
        entry.value
      ),
    }))
}

/**
 * The researched context behind a contact, plus what they have done with our email.
 *
 * The two prose fields lead, because they are what the owner actually reads before writing to
 * somebody. The short facts sit underneath as a row of labels, and engagement comes last: it
 * answers a different question and only exists once a campaign has gone out.
 */
function ContactDetailPanel({
  contact,
  engagement,
}: {
  contact: BusinessContactWithClicks
  engagement: EngagementState | undefined
}) {
  const hasResearch = Boolean(
    contact.angle ||
      contact.openingLine ||
      contact.roomFit ||
      contact.roomFitNote ||
      contact.distanceNote ||
      contact.staffEstimate ||
      contact.sendTiming ||
      contact.cluster ||
      contact.notes,
  )

  const roomFit = [contact.roomFit, contact.roomFitNote].filter(Boolean).join(' - ')

  return (
    <div className="space-y-5 py-2">
      {hasResearch ? (
        <>
          <DescriptionList
            columns={2}
            items={facts([
              { key: 'angle', label: 'Why they should care', value: contact.angle },
              {
                key: 'opening',
                label: 'Opening line',
                value: contact.openingLine,
                note: 'Written for a one-to-one approach. It is never merged into a campaign email.',
              },
            ])}
          />

          <DescriptionList
            columns={3}
            items={facts([
              { key: 'room', label: 'Fits our room', value: roomFit || null },
              { key: 'distance', label: 'Distance', value: contact.distanceNote },
              { key: 'staff', label: 'Staff', value: contact.staffEstimate },
              { key: 'timing', label: 'Best time to contact', value: contact.sendTiming },
              { key: 'area', label: 'Area', value: contact.cluster },
              { key: 'notes', label: 'Notes', value: contact.notes, span: 3 },
            ])}
          />
        </>
      ) : (
        <p className="text-sm text-text-muted">
          No researched context for this contact yet.
        </p>
      )}

      <div className="border-t border-border pt-4">
        {/* h3: the contacts table sits in a Card with no CardHeader. */}
        <SubHeading as="h3">Engagement</SubHeading>
        {engagement === undefined || engagement.status === 'loading' ? (
          <PageLoading inline label="Loading engagement" className="py-4" />
        ) : engagement.status === 'error' ? (
          <Alert tone="danger" size="sm" title="Could not load engagement" className="mt-2">
            <span className="break-words">{engagement.message}</span>
          </Alert>
        ) : (
          <>
            <DescriptionList
              columns={3}
              className="mt-2"
              items={[
                { key: 'sent', label: 'Campaigns sent', value: String(engagement.data.campaignsSent) },
                { key: 'delivered', label: 'Delivered', value: String(engagement.data.delivered) },
                { key: 'bounced', label: 'Bounced', value: String(engagement.data.bounced) },
                {
                  key: 'clicks',
                  label: 'Link clicks',
                  value: engagement.data.lastClickedAt
                    ? `${engagement.data.clicks}, last ${formatDateTimeInLondon(engagement.data.lastClickedAt)}`
                    : String(engagement.data.clicks),
                },
                { key: 'bookings', label: 'Bookings', value: String(engagement.data.conversions.bookings) },
                {
                  key: 'enquiries',
                  label: 'Enquiries',
                  value: engagement.data.lastConversionAt
                    ? `${engagement.data.conversions.enquiries}, last ${formatDateTimeInLondon(engagement.data.lastConversionAt)}`
                    : String(engagement.data.conversions.enquiries),
                },
              ]}
            />
            <p className="mt-2 text-xs text-text-muted">
              Clicks, bookings and enquiries are counted through our own short links, across
              every campaign this contact has been sent. An enquiry is a question, not a
              booking.
            </p>
          </>
        )}
      </div>
    </div>
  )
}

function EditContactModal({
  contact,
  knownTags,
  onClose,
  onSaved,
}: {
  contact: BusinessContact
  knownTags: MarketingTagCount[]
  onClose: () => void
  onSaved: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [tagError, setTagError] = useState<string | undefined>(undefined)
  const [form, setForm] = useState({
    contactName: contact.contactName ?? '',
    companyName: contact.companyName ?? '',
    jobTitle: contact.jobTitle ?? '',
    tags: contact.tags.join(', '),
  })

  function update(field: keyof typeof form, value: string) {
    setForm((prev) => ({ ...prev, [field]: value }))
    if (field === 'tags') setTagError(undefined)
    setSaveError(null)
  }

  async function handleSave(event?: React.FormEvent) {
    event?.preventDefault()
    if (saving) return

    const tags = parseTagList(form.tags)
    const invalidTags = tagsError(tags)
    if (invalidTags) {
      setTagError(invalidTags)
      return
    }

    setSaving(true)
    let result: Awaited<ReturnType<typeof updateBusinessContact>>
    try {
      result = await updateBusinessContact(contact.id, {
        contactName: form.contactName.trim() || null,
        companyName: form.companyName.trim() || null,
        jobTitle: form.jobTitle.trim() || null,
        tags,
      })
    } catch {
      result = { error: 'Could not reach the server. Check your connection and try again.' }
    }
    setSaving(false)

    if (result.error) {
      setSaveError(result.error)
      return
    }
    toast.success('Contact updated.')
    onSaved()
  }

  return (
    <ContactModalShell
      title="Edit Contact"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => handleSave()} loading={saving}>
            Save Changes
          </Button>
        </>
      }
    >
      <form className="space-y-4" onSubmit={handleSave} noValidate>
        <p className="text-sm text-text-muted break-all">{contact.email}</p>
        {saveError && (
          <Alert tone="danger" size="sm" title="Changes not saved">
            <span className="break-words">{saveError}</span>
          </Alert>
        )}
        <Input
          label="Contact name"
          value={form.contactName}
          maxLength={200}
          onChange={(event) => update('contactName', event.target.value)}
          fullWidth
        />
        <Input
          label="Company name"
          value={form.companyName}
          maxLength={200}
          onChange={(event) => update('companyName', event.target.value)}
          fullWidth
        />
        <Input
          label="Job title"
          value={form.jobTitle}
          maxLength={200}
          onChange={(event) => update('jobTitle', event.target.value)}
          fullWidth
        />
        <TagsField
          value={form.tags}
          onChange={(value) => update('tags', value)}
          knownTags={knownTags}
          error={tagError}
        />
      </form>
    </ContactModalShell>
  )
}

/** Small wrapper so the local modals share the same Modal props. */
function ContactModalShell({
  title,
  onClose,
  footer,
  children,
}: {
  title: string
  onClose: () => void
  footer: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <Modal open onClose={onClose} title={title} width="lg" footer={footer}>
      {children}
    </Modal>
  )
}
