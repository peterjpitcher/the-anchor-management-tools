'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Badge, Button, Card, CardBody, CardHeader, ConfirmDialog, DescriptionList, LinkButton, Textarea, toast } from '@/ds'
import { sendUploadedReminder, startNewVersion, withdrawUploadedDocument } from '@/app/actions/signing-upload-manage'
import { SIGNING_METHOD_LABEL, SIGNING_PARTY_STATUS_LABEL, SIGNING_PARTY_STATUS_TONE, signingDocumentStatusFor } from '@/components/features/signing/status-ui'
import { formatDateTimeInLondon } from '@/lib/dateUtils'
import { FIELD_TYPE_LABEL } from '@/lib/signing/uploads/field-labels'
import type { UploadedDocumentRecord as UploadedDocumentRecordData, UploadedRecordEvent, UploadedRecordField } from '@/lib/signing/uploads/record-types'
import { UPLOADED_STATUS_LABEL, UPLOADED_STATUS_TONE } from '@/lib/signing/uploads/status'
import type { SigningEventName } from '@/lib/signing/types'

const BRAND_NAME = { staff: 'Orange Jelly', guest: 'The Anchor' } as const

function when(iso: string): string {
  return formatDateTimeInLondon(iso, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

function day(iso: string): string {
  return formatDateTimeInLondon(iso, { day: 'numeric', month: 'short', year: 'numeric' })
}

/** Plain words for each trail entry. Written out in full so nobody has to read the raw event name. */
const EVENT_TEXT: Record<SigningEventName, string> = {
  created: 'Document created',
  sent: 'Email sent',
  opened: 'Opened the link',
  document_viewed: 'Opened the document',
  identity_check_passed: 'Passed the identity check',
  identity_check_failed: 'Failed the identity check',
  signed: 'Signed',
  declined: 'Declined to sign',
  completed: 'Everyone has signed',
  finalised: 'Finished copy made',
  reminded: 'Reminder sent',
  resent: 'New link sent',
  voided: 'Withdrawn',
  superseded: 'Replaced by a newer version',
  expired: 'Expired',
  downloaded: 'Downloaded',
  field_saved: 'Saved a box',
  signature_added: 'Signature added',
}

function eventLine(event: UploadedRecordEvent): string {
  const meta = event.meta ?? {}
  if (event.event === 'sent') {
    if (meta.what === 'signed_copy') return 'Finished copy emailed'
    if (meta.what === 'owner_copy') return 'Your copy emailed'
    if (meta.what === 'withdrawn_notice') return 'Told it was withdrawn'
    return 'Signing link emailed'
  }
  if (event.event === 'voided' && typeof meta.reason === 'string' && meta.reason) return `Withdrawn: ${meta.reason}`
  return EVENT_TEXT[event.event] ?? event.event
}

function fieldValueText(field: UploadedRecordField): string {
  if (field.type === 'checkbox') return field.filled_at ? (field.value === 'true' ? 'Ticked' : 'Not ticked') : 'Not done yet'
  if (field.type === 'text') return field.value?.trim() ? field.value : 'Not filled in yet'
  return field.filled_at ? `Done ${when(field.filled_at)}` : 'Not done yet'
}

export interface UploadedDocumentRecordProps {
  record: UploadedDocumentRecordData
}

/**
 * The record of a sent uploaded document: where it has got to, each person, what they filled in,
 * the trail, the downloads, and what the owner can still do (chase, withdraw, send a new version).
 * A button that makes no sense for the document's status is not shown.
 */
export function UploadedDocumentRecord({ record }: UploadedDocumentRecordProps): React.JSX.Element {
  const router = useRouter()
  const { draft, document, versions } = record
  const status = signingDocumentStatusFor(document, document.parties)
  const open = record.status === 'waiting' || record.status === 'part_signed'
  const latest = versions[0]
  const isLatest = !latest || latest.isThis
  const canNewVersion = isLatest && record.status !== 'superseded'
  const newerDraft = !isLatest && latest && latest.documentId === null ? latest : null

  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [withdrawing, setWithdrawing] = useState(false)
  const [reason, setReason] = useState('')

  async function remind(partyId: string, name: string): Promise<void> {
    setBusyKey(`remind:${partyId}`)
    try {
      const result = await sendUploadedReminder(partyId)
      if (result.error) {
        toast.error(result.error)
        return
      }
      toast.success(`New link sent to ${name}. Their earlier link no longer works.`)
      router.refresh()
    } catch {
      toast.error('The reminder was not sent. Try again.')
    } finally {
      setBusyKey(null)
    }
  }

  async function newVersion(): Promise<void> {
    setBusyKey('version')
    try {
      const result = await startNewVersion({ documentId: document.id })
      if (result.error || !result.data) {
        toast.error(result.error ?? 'The new version could not be started. Try again.')
        return
      }
      router.push(`/documents-to-sign/${result.data.draftId}`)
    } catch {
      toast.error('The new version could not be started. Try again.')
    } finally {
      setBusyKey(null)
    }
  }

  async function withdraw(): Promise<void> {
    if (!reason.trim()) throw new Error('Say why you are withdrawing this document.')
    const result = await withdrawUploadedDocument({ documentId: document.id, reason: reason.trim() })
    if (result.error) throw new Error(result.error)
    const failed = result.data?.failedNotices ?? []
    if (failed.length > 0) {
      toast.warning(`Withdrawn. We could not tell ${failed.join(', ')}. Let them know yourself.`)
    } else {
      toast.success('Withdrawn. Every link has stopped working.')
    }
    setReason('')
    router.refresh()
  }

  const fieldsByParty = new Map<string, UploadedRecordField[]>()
  for (const field of record.fields) {
    const list = fieldsByParty.get(field.party_id) ?? []
    list.push(field)
    fieldsByParty.set(field.party_id, list)
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader title="Where it has got to" action={<Badge tone={status.tone}>{status.label}</Badge>} />
        <CardBody>
          <div className="flex flex-col gap-5">
            <DescriptionList
              items={[
                { key: 'from', label: 'Sent as', value: BRAND_NAME[draft.brand] },
                { key: 'sent', label: 'Sent', value: when(document.sent_at) },
                { key: 'expires', label: 'Links stop working', value: day(document.expires_at) },
                { key: 'pages', label: 'Pages', value: String(draft.pageCount) },
                ...(document.completed_at ? [{ key: 'completed', label: 'Completed', value: when(document.completed_at) }] : []),
                ...(document.voided_at
                  ? [{ key: 'withdrawn', label: 'Withdrawn', value: `${when(document.voided_at)}${document.void_reason ? `: ${document.void_reason}` : ''}`, span: 2 as const }]
                  : []),
                ...(draft.message ? [{ key: 'message', label: 'Your message to the signers', value: draft.message, span: 2 as const }] : []),
              ]}
            />

            <div className="flex flex-wrap gap-2">
              <LinkButton href={`/api/signing/documents/${document.id}/pdf`} variant="secondary" download>
                {record.status === 'completed' ? 'Download Finished PDF' : 'Download Copy as Sent'}
              </LinkButton>
              <LinkButton href={`/api/signing/uploads/${draft.id}/file`} variant="ghost" download>
                Download Original Upload
              </LinkButton>
              {open && (
                <Button variant="danger" onClick={() => setWithdrawing(true)}>
                  Withdraw
                </Button>
              )}
              {canNewVersion && (
                <Button variant="secondary" onClick={() => void newVersion()} loading={busyKey === 'version'}>
                  Send a New Version
                </Button>
              )}
              {newerDraft && (
                <LinkButton href={`/documents-to-sign/${newerDraft.draftId}`} variant="secondary">
                  {`Open Draft of Version ${newerDraft.version}`}
                </LinkButton>
              )}
            </div>
            {record.status === 'completed' && (
              <p className="text-xs text-text-muted">Everyone signed. The finished copy has been emailed to each person and to you.</p>
            )}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="People" />
        <CardBody>
          <ul className="flex flex-col divide-y divide-border">
            {document.parties.map((party) => {
              const own = fieldsByParty.get(party.id) ?? []
              const isOwner = party.role === 'company'
              const canRemind = open && !isOwner && party.status === 'pending' && Boolean(party.email)
              return (
                <li key={party.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-ui font-semibold text-text">{isOwner ? `${party.name} (you)` : party.name}</span>
                    {party.email && <span className="text-ui text-text-muted">{party.email}</span>}
                    <Badge tone={SIGNING_PARTY_STATUS_TONE[party.status]}>{SIGNING_PARTY_STATUS_LABEL[party.status]}</Badge>
                    {canRemind && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void remind(party.id, party.name)}
                        loading={busyKey === `remind:${party.id}`}
                        aria-label={`Remind ${party.name}`}
                      >
                        Remind
                      </Button>
                    )}
                  </div>
                  <p className="text-xs text-text-muted">
                    {party.status === 'signed' && party.signed_at
                      ? `Signed ${when(party.signed_at)}${party.method ? ` ${SIGNING_METHOD_LABEL[party.method]}` : ''}${party.typed_name ? ` as ${party.typed_name}` : ''}.`
                      : party.status === 'declined'
                        ? `Declined${party.declined_at ? ` ${when(party.declined_at)}` : ''}${party.decline_reason ? `: ${party.decline_reason}` : ''}.`
                        : party.document_viewed_at
                          ? `Has opened the document (${when(party.document_viewed_at)}). Not signed yet.`
                          : 'Has not opened the document yet.'}
                    {party.signing_for_company && party.company_name ? ` Signing for ${party.company_name}.` : ''}
                  </p>
                  {own.length > 0 && (
                    <ul className="flex flex-col gap-1 text-xs text-text-muted">
                      {own.map((field) => (
                        <li key={field.id}>
                          <span className="font-medium text-text">{field.type === 'text' ? (field.label ?? 'Text') : FIELD_TYPE_LABEL[field.type]}</span>
                          {` (page ${field.page}): ${fieldValueText(field)}`}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="What has happened" />
        <CardBody>
          {record.events.length === 0 ? (
            <p className="text-ui text-text-muted">Nothing has been recorded yet.</p>
          ) : (
            <ol className="flex flex-col gap-2">
              {record.events.map((event) => (
                <li key={event.id} className="flex flex-wrap gap-x-3 text-ui text-text">
                  <span className="text-text-muted">{when(event.occurred_at)}</span>
                  <span>{eventLine(event)}</span>
                  {event.partyName && <span className="text-text-muted">{event.partyName}</span>}
                </li>
              ))}
            </ol>
          )}
        </CardBody>
      </Card>

      {versions.length > 1 && (
        <Card>
          <CardHeader title="Versions" />
          <CardBody>
            <ul className="flex flex-col gap-2">
              {versions.map((version) => (
                <li key={version.draftId} className="flex flex-wrap items-center gap-2 text-ui">
                  <span className="font-semibold text-text">{`Version ${version.version}`}</span>
                  <Badge tone={version.status === 'draft' ? 'neutral' : UPLOADED_STATUS_TONE[version.status]}>
                    {version.status === 'draft' ? 'Draft' : UPLOADED_STATUS_LABEL[version.status]}
                  </Badge>
                  {version.sentAt && <span className="text-text-muted">{`Sent ${day(version.sentAt)}`}</span>}
                  {version.isThis ? (
                    <span className="text-text-muted">This version</span>
                  ) : (
                    <LinkButton href={`/documents-to-sign/${version.draftId}`} variant="ghost" size="sm">
                      Open
                    </LinkButton>
                  )}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}

      <ConfirmDialog
        open={withdrawing}
        onClose={() => setWithdrawing(false)}
        onConfirm={withdraw}
        title="Withdraw This Document"
        tone="danger"
        confirmLabel="Withdraw"
        cancelLabel="Keep It"
        message={
          <div className="flex flex-col gap-3">
            <Alert tone="warning" size="sm">
              Every link stops working at once. People who have already signed are emailed to say it was withdrawn. This cannot be undone.
            </Alert>
            <Textarea label="Why are you withdrawing it?" value={reason} maxLength={500} rows={3} onChange={(event) => setReason(event.target.value)} />
          </div>
        }
      />
    </div>
  )
}
