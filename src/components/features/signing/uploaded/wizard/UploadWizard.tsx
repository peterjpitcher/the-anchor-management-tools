'use client'

import { useReducer, useRef, useState } from 'react'
import { Alert, Button, Stepper } from '@/ds'
import { getUploadDraft, saveDraftFields, saveDraftRecipients } from '@/app/actions/signing-uploads'
import type { ActionResult, DraftField, DraftRecipient, UploadDraft } from '@/lib/signing/uploads/types'
import { FieldPlacementStep } from './FieldPlacementStep'
import { ReviewStep } from './ReviewStep'
import { SignPartStep } from './SignPartStep'
import { SignersStep } from './SignersStep'
import { UploadStep } from './UploadStep'
import { useDraftSave, type SaveOutcome } from './useDraftSave'
import { addRecipient, fieldsReducer, recipientsAreValid, removeRecipient, validateRecipients } from './wizard-state'

export interface UploadWizardProps {
  draft: UploadDraft
  ownerHasSavedSignature: boolean
}

type WizardStep = 1 | 2 | 3 | 4 | 5

const STALE_MESSAGE = 'Someone changed this draft. Reload it to see the latest, then make your changes again.'
const SAVE_FAILED_MESSAGE = 'Your changes could not be saved. Check your connection and try again.'

/** Where a returning owner should land: the first step that still has something to do. */
function firstOpenStep(draft: UploadDraft): WizardStep {
  if (!draft.originalPdfPath) return 1
  if (draft.recipients.length === 0) return 2
  // A draft he has already signed goes straight to the review. Anything else starts at the fields,
  // one Continue away from signing.
  return draft.ownerSignedAt && draft.ownerSignature ? 5 : 3
}

/**
 * The guided screen for preparing and sending an uploaded document: upload, who signs, place
 * fields, sign your part, review and send. Sending never happens here without the owner's
 * sign-off on the draft as it now stands: a sign-off the database cleared (or a Send the server
 * refused as out of date) takes him back to step 4 with a plain explanation.
 *
 * The people and fields on screen are the working copy. Each change is saved a moment later with
 * the draft's last-updated time, so a change made elsewhere is noticed (`stale`) instead of being
 * overwritten. A failed save keeps the working copy and says so.
 */
export function UploadWizard({ draft: initialDraft, ownerHasSavedSignature }: UploadWizardProps): React.JSX.Element {
  const [draft, setDraft] = useState<UploadDraft>(initialDraft)
  const draftRef = useRef<UploadDraft>(initialDraft)
  const [recipients, setRecipients] = useState<DraftRecipient[]>(initialDraft.recipients)
  const [fields, dispatchFields] = useReducer(fieldsReducer, initialDraft.fields)
  const [step, setStep] = useState<WizardStep>(() => firstOpenStep(initialDraft))
  const [stale, setStale] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [reloadError, setReloadError] = useState<string | null>(null)
  const [clearedNotice, setClearedNotice] = useState<string | null>(null)
  const [mustResign, setMustResign] = useState(false)

  // Saves go one after another, so each one carries the time the one before it produced.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = queueRef.current.then(task, task)
    queueRef.current = next.catch(() => undefined)
    return next
  }

  /** Takes a draft from the server, and says so when it shows the owner's sign-off has gone. */
  function acceptDraft(next: UploadDraft, what: string): void {
    if (draftRef.current.ownerSignature && !next.ownerSignature) {
      setClearedNotice(`Your signature was cleared because you changed ${what}. Sign again when you are happy with the document.`)
    }
    draftRef.current = next
    setDraft(next)
  }

  function interpret(result: ActionResult<{ draft: UploadDraft }>, what: string): SaveOutcome {
    if (!result.error && result.data?.draft) {
      acceptDraft(result.data.draft, what)
      return { ok: true }
    }
    if (result.code === 'stale') {
      setStale(true)
      return { ok: false, stale: true, error: STALE_MESSAGE }
    }
    return { ok: false, error: result.error?.trim() ? result.error : SAVE_FAILED_MESSAGE }
  }

  // Fields are declared first: when a person is removed, their fields are saved away before the
  // shorter list of people, so the server never holds a field for someone who is gone.
  const fieldsSave = useDraftSave<DraftField[]>({
    value: fields,
    enabled: !stale,
    save: (value) =>
      serial(async () =>
        interpret(
          await saveDraftFields({ draftId: draftRef.current.id, expectedUpdatedAt: draftRef.current.updatedAt, fields: value }),
          'the fields'
        )
      ),
  })

  // An empty list is a complete answer for a draft (the owner removed the last person), so it
  // saves; only a half-typed list is held back. Continuing past step 2 still needs one signer.
  const recipientsValid = recipients.length === 0 || recipientsAreValid(recipients)
  const recipientsSave = useDraftSave<DraftRecipient[]>({
    value: recipients,
    enabled: recipientsValid && !stale,
    save: (value) =>
      serial(async () =>
        interpret(
          await saveDraftRecipients({ draftId: draftRef.current.id, expectedUpdatedAt: draftRef.current.updatedAt, recipients: value }),
          'the people'
        )
      ),
  })

  /** The server's copy replaces what is on screen. */
  function adoptDraft(next: UploadDraft, what = 'the document'): void {
    acceptDraft(next, what)
    setRecipients(next.recipients)
    dispatchFields({ type: 'reset', fields: next.fields })
    recipientsSave.markSaved(next.recipients)
    fieldsSave.markSaved(next.fields)
  }

  async function reload(): Promise<void> {
    setReloading(true)
    setReloadError(null)
    try {
      const result = await getUploadDraft(draftRef.current.id)
      if (result.error || !result.data) {
        setReloadError(result.error?.trim() ? result.error : 'The draft could not be reloaded. Try again.')
        return
      }
      adoptDraft(result.data)
      setStale(false)
      setStep(firstOpenStep(result.data))
    } catch {
      setReloadError('The draft could not be reloaded. Try again.')
    } finally {
      setReloading(false)
    }
  }

  function goToSigners(): void {
    // Start with one empty row so the owner has something to type into.
    if (recipients.length === 0) setRecipients(addRecipient(recipients))
    setStep(2)
  }

  async function leaveSigners(next: WizardStep): Promise<void> {
    // Going back keeps whatever is half typed on screen; only a complete list is saved.
    if (!(await fieldsSave.flush())) return
    if (recipientsValid && !(await recipientsSave.flush())) return
    setStep(next)
  }

  async function leaveFields(next: WizardStep): Promise<void> {
    if (!(await fieldsSave.flush())) return
    setStep(next)
  }

  /** Send or a save said the sign-off is gone or out of date: fetch the draft as it is and ask him to sign again. */
  async function needsSignOff(message: string): Promise<void> {
    try {
      const result = await getUploadDraft(draftRef.current.id)
      if (!result.error && result.data) adoptDraft(result.data)
    } catch {
      // The step 4 form still works against the draft on screen; a stale one is caught when he signs.
    }
    setMustResign(true)
    setClearedNotice(message)
    setStep(4)
  }

  function handleRemove(key: string): void {
    const result = removeRecipient(recipients, fields, key)
    setRecipients(result.recipients)
    dispatchFields({ type: 'reset', fields: result.fields })
  }

  const saving = recipientsSave.status === 'saving' || fieldsSave.status === 'saving'
  const saveError = recipientsSave.status === 'error' ? recipientsSave.error : fieldsSave.status === 'error' ? fieldsSave.error : null
  const unsavedInvalid = step === 2 && recipientsSave.dirty && !recipientsValid && recipients.length > 0
  const showSaveLine = step >= 2 && step <= 3

  const stepStatus = (index: number): 'done' | 'active' | 'upcoming' => {
    if (index < step - 1) return 'done'
    if (index === step - 1) return 'active'
    return 'upcoming'
  }
  const steps = [
    { label: 'Upload', status: stepStatus(0) },
    { label: 'Who signs', status: stepStatus(1) },
    { label: 'Place fields', status: stepStatus(2) },
    { label: 'Sign your part', status: stepStatus(3) },
    { label: 'Review and send', status: stepStatus(4) },
  ]

  return (
    <div className="flex flex-col gap-6">
      {stale && (
        <Alert tone="danger" title="This draft has changed">
          <p>{STALE_MESSAGE}</p>
          {reloadError && <p className="mt-1">{reloadError}</p>}
          <div className="mt-3">
            <Button size="sm" variant="secondary" onClick={() => void reload()} loading={reloading}>
              Try Again
            </Button>
          </div>
        </Alert>
      )}

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
        <Stepper steps={steps} className="lg:w-60 lg:shrink-0" />

        <div className="flex min-w-0 flex-1 flex-col gap-4">
          {showSaveLine && (
            <div className="flex flex-col gap-3">
              {saveError && !stale && (
                <Alert tone="danger" title="Your changes are not saved">
                  <p>{saveError}</p>
                  <p className="mt-1">What you have typed is still on screen.</p>
                  <div className="mt-3">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        if (recipientsSave.status === 'error') void recipientsSave.retry()
                        if (fieldsSave.status === 'error') void fieldsSave.retry()
                      }}
                    >
                      Try Again
                    </Button>
                  </div>
                </Alert>
              )}
              <p className="text-xs text-text-soft" role="status" aria-live="polite">
                {saving
                  ? 'Saving...'
                  : unsavedInvalid
                    ? 'Not saved yet. Fill in each person\'s name and email to save.'
                    : saveError
                      ? 'Not saved'
                      : recipientsSave.status === 'saved' || fieldsSave.status === 'saved'
                        ? 'Saved'
                        : 'Changes are saved as you go.'}
              </p>
            </div>
          )}

          {step === 1 ? (
            <UploadStep
              draft={draft}
              fieldCount={fields.length}
              onFileReplaced={(next) => adoptDraft(next, 'the file')}
              onDetailsSaved={(next) => acceptDraft(next, 'the details')}
              onStale={() => setStale(true)}
              onContinue={goToSigners}
            />
          ) : step === 2 ? (
            <SignersStep
              brand={draft.brand}
              recipients={recipients}
              fields={fields}
              vendorId={draft.vendorId}
              onChange={setRecipients}
              onRemove={handleRemove}
              onBack={() => void leaveSigners(1)}
              onContinue={() => {
                if (Object.keys(validateRecipients(recipients)).length === 0) void leaveSigners(3)
              }}
            />
          ) : step === 3 ? (
            <FieldPlacementStep
              draft={draft}
              recipients={recipients}
              fields={fields}
              ownerHasSavedSignature={ownerHasSavedSignature}
              onFieldsAction={dispatchFields}
              onBack={() => void leaveFields(2)}
              onContinue={() => void leaveFields(4)}
              continuing={fieldsSave.status === 'saving'}
            />
          ) : step === 4 ? (
            <SignPartStep
              key={`${draft.id}-${draft.updatedAt}`}
              draft={draft}
              clearedNotice={clearedNotice}
              forceSign={mustResign}
              onSigned={(next) => {
                adoptDraft(next)
                setMustResign(false)
                setClearedNotice(null)
                setStep(5)
              }}
              onStale={() => setStale(true)}
              onBack={() => setStep(3)}
              onContinue={() => setStep(5)}
            />
          ) : (
            <ReviewStep
              key={`${draft.id}-${draft.ownerSignedAt ?? 'unsigned'}`}
              draft={draft}
              onDraftChanged={(next) => acceptDraft(next, 'the details')}
              onNeedsSignOff={(message) => void needsSignOff(message)}
              onStale={() => setStale(true)}
              onBack={() => setStep(4)}
            />
          )}
        </div>
      </div>
    </div>
  )
}
