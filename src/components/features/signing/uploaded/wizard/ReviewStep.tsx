'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Badge, Button, Card, ConfirmDialog, Spinner, SubHeading, Textarea, toast } from '@/ds'
import { updateDraftDetails } from '@/app/actions/signing-uploads'
import { sendUploadedDocument } from '@/app/actions/signing-upload-send'
import { failedDeliveryToasts } from '@/components/features/signing/delivery-outcome'
import type { PartyDelivery } from '@/lib/signing/service'
import { SIGNER_COLOUR_CLASSES } from '@/lib/signing/uploads/fields'
import { MAX_MESSAGE_LENGTH } from '@/lib/signing/uploads/limits'
import { OWNER_RECIPIENT_KEY, type UploadDraft } from '@/lib/signing/uploads/types'
import { fractionToPixels, signerColourFor } from '../canvas-math'
import { FieldBox } from '../FieldBox'
import { PdfPagesLazy } from '../PdfPagesLazy'
import { usePdfBytes } from '../usePdfBytes'
import { useColumnWidth } from './SignPartStep'
import { WORKSPACE_DOCUMENT_PANE, WORKSPACE_GRID, WORKSPACE_SETTINGS_PANE } from './workspace-layout'
import { BRAND_LABEL } from './UploadStep'
import { describeFieldsFor, recipientDisplayName, signerColourName } from './wizard-state'

const SIGN_AGAIN_MESSAGE = 'The document changed after you signed it. Sign it again before sending.'

export interface ReviewStepProps {
  draft: UploadDraft
  /** The draft as the server now has it (after the personal message was saved). */
  onDraftChanged: (draft: UploadDraft) => void
  /** The sign-off is missing or out of date: the wizard goes back to step 4 and says why. */
  onNeedsSignOff: (message: string) => void
  /** Someone changed the draft: the wizard shows its reload banner. */
  onStale: () => void
  onBack: () => void
}

interface SentState {
  documentId: string
  deliveries: PartyDelivery[]
}

/**
 * Step 5: look at exactly what the signers will receive, then Send. The preview is the owner-signed
 * PDF built on the server. Send sits behind one confirmation that names the email addresses,
 * because a send cannot be undone, only withdrawn. A refusal is shown as the server worded it and
 * nothing looks sent unless the server said so.
 */
export function ReviewStep({ draft, onDraftChanged, onNeedsSignOff, onStale, onBack }: ReviewStepProps): React.JSX.Element {
  const router = useRouter()
  const [message, setMessage] = useState(draft.message ?? '')
  const [messageError, setMessageError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [sent, setSent] = useState<SentState | null>(null)
  const [previewAttempt, setPreviewAttempt] = useState(0)

  const bytes = usePdfBytes(`/api/signing/uploads/${draft.id}/preview?v=${encodeURIComponent(draft.ownerSignedAt ?? 'none')}&n=${previewAttempt}`)
  const column = useColumnWidth(880)

  const signers = draft.recipients
  const addresses = signers.map((person) => person.email).join(', ')
  const outsideFields = draft.fields.filter((field) => field.recipientKey !== OWNER_RECIPIENT_KEY)

  /** Saves the personal message when it changed. Returns the draft to send against, or null when it failed. */
  async function persistMessage(): Promise<UploadDraft | null> {
    const wanted = message.trim() ? message.trim() : null
    if (wanted === (draft.message ?? null)) return draft
    const result = await updateDraftDetails({ draftId: draft.id, expectedUpdatedAt: draft.updatedAt, message: wanted })
    if (result.error || !result.data) {
      if (result.code === 'stale') onStale()
      setMessageError(result.error?.trim() ? result.error : 'Your message could not be saved. Try again.')
      return null
    }
    setMessageError(null)
    onDraftChanged(result.data.draft)
    return result.data.draft
  }

  async function send(): Promise<void> {
    const current = await persistMessage()
    if (!current) throw new Error('Your message could not be saved, so nothing was sent. Fix the message and try again.')
    if (!current.ownerSignedAt) {
      setConfirming(false)
      onNeedsSignOff(SIGN_AGAIN_MESSAGE)
      return
    }

    const result = await sendUploadedDocument({ draftId: current.id, expectedUpdatedAt: current.updatedAt })
    if (result.error || !result.data) {
      if (result.code === 'not_signed_off' || result.code === 'signoff_stale') {
        setConfirming(false)
        onNeedsSignOff(result.error?.trim() ? result.error : SIGN_AGAIN_MESSAGE)
        return
      }
      if (result.code === 'stale') onStale()
      throw new Error(result.error?.trim() ? result.error : 'The document was not sent. Nothing has gone to anyone. Try again.')
    }
    setSent({ documentId: result.data.documentId, deliveries: result.data.deliveries })
    toast.success('Sent')
  }

  if (sent) {
    const problems = failedDeliveryToasts(sent.deliveries, { noun: draft.title })
    return (
      <Card>
        <div className="flex flex-col gap-4">
          <Alert tone="success" title="Sent for signing">
            {`"${draft.title}" has been sent. Each person has their own link.`}
          </Alert>
          <ul className="flex flex-col gap-2">
            {sent.deliveries.map((delivery) => (
              <li key={delivery.partyId} className="flex flex-wrap items-center gap-2 text-ui text-text">
                <span className="font-semibold">{delivery.name}</span>
                <span className="text-text-muted">{delivery.email ?? 'No email address'}</span>
                {delivery.email_status === 'sent' && <Badge tone="success">Email sent</Badge>}
                {delivery.email_status === 'failed' && <Badge tone="danger">Email not confirmed</Badge>}
                {delivery.email_status === 'none' && <Badge tone="warning">No email sent</Badge>}
              </li>
            ))}
          </ul>
          {problems.map((problem) => (
            <Alert key={problem.message} tone={problem.kind === 'error' ? 'danger' : 'warning'}>
              {problem.message}
            </Alert>
          ))}
          <div>
            <Button onClick={() => router.refresh()}>View the Record</Button>
          </div>
        </div>
      </Card>
    )
  }

  return (
    <Card>
      <div className="flex flex-col gap-5">
        <div>
          <SubHeading as="h3" className="text-base">Step 5: Review and send</SubHeading>
          <p className="mt-1 text-ui text-text-muted">
            This is the document as your signers will receive it. Your signature is in place and their empty boxes are outlined.
          </p>
        </div>

        <div className={`${WORKSPACE_GRID} lg:grid-cols-[20rem_minmax(0,1fr)]`}>
          <div className={WORKSPACE_SETTINGS_PANE}>
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium uppercase tracking-wider text-text-muted">Sent as</span>
              <p className="text-ui text-text">{BRAND_LABEL[draft.brand]}</p>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium uppercase tracking-wider text-text-muted">Who it goes to</span>
              <ul className="flex flex-col gap-2">
                {signers.map((person) => (
                  <li key={person.key} className="flex items-start gap-2 text-xs text-text-muted">
                    <span
                      className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${SIGNER_COLOUR_CLASSES[signerColourName(signers, person.key)].dot}`}
                      aria-hidden="true"
                    />
                    <span>
                      <span className="font-semibold text-text">{recipientDisplayName(person)}</span>
                      {` (${person.email})`}
                      {person.signingForCompany && person.companyName ? `, for ${person.companyName}` : ''}
                      {`: ${describeFieldsFor(draft.fields, person.key)}`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <Textarea
              label="A short message to the signers (optional)"
              hint={`Shown in the email. ${MAX_MESSAGE_LENGTH - message.length} characters left.`}
              value={message}
              maxLength={MAX_MESSAGE_LENGTH}
              rows={4}
              error={messageError ?? undefined}
              onChange={(event) => setMessage(event.target.value)}
              onBlur={() => void persistMessage()}
            />

            <Alert tone="warning" title="Sending cannot be undone">
              Once sent, the document and the people are frozen. You can only withdraw it or send a new version.
            </Alert>

            <div className="flex justify-between gap-3">
              <Button variant="secondary" onClick={onBack}>
                Back
              </Button>
              <Button onClick={() => setConfirming(true)} disabled={bytes.loading || signers.length === 0}>
                Send
              </Button>
            </div>
          </div>

          <div className={WORKSPACE_DOCUMENT_PANE} data-document-pane><div ref={column.ref}>
            {bytes.error ? (
              <Alert tone="danger" title="The preview could not be built">
                <p>Nothing has been sent. If you changed the document after signing, go back and sign again.</p>
                <div className="mt-3">
                  <Button size="sm" variant="secondary" onClick={() => setPreviewAttempt((count) => count + 1)}>
                    Try Again
                  </Button>
                </div>
              </Alert>
            ) : bytes.loading || !bytes.data ? (
              <div className="flex items-center gap-2 py-10 text-ui text-text-muted">
                <Spinner />
                <span>Building the preview...</span>
              </div>
            ) : (
              <PdfPagesLazy
                data={bytes.data}
                pages={draft.pages}
                width={column.width}
                renderOverlay={(page, pixelSize) => (
                  <div className="pointer-events-none absolute inset-0">
                    {outsideFields
                      .filter((field) => field.page === page.page)
                      .map((field) => {
                        const box = fractionToPixels(field, pixelSize)
                        return (
                          <div
                            key={field.id}
                            data-outline-field={field.id}
                            className="absolute"
                            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
                          >
                            <FieldBox field={field} colour={signerColourFor(field.recipientKey, signers)} />
                          </div>
                        )
                      })}
                  </div>
                )}
              />
            )}
          </div></div>
        </div>
      </div>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={send}
        title="Send for Signing"
        tone="primary"
        confirmLabel="Send"
        cancelLabel="Cancel"
        message={
          <div className="flex flex-col gap-2">
            <p>{`This emails a signing link to: ${addresses}.`}</p>
            <p>Once sent, the document and the people are frozen. A send cannot be undone, only withdrawn.</p>
          </div>
        }
      />
    </Card>
  )
}
