'use client'

import { useReducer, useRef, useState } from 'react'
import { Alert, Button, LinkButton, Stepper } from '@/ds'
import { getUploadDraft, saveDraftFields, saveDraftRecipients } from '@/app/actions/signing-uploads'
import type { ActionResult, DraftField, DraftRecipient, UploadDraft } from '@/lib/signing/uploads/types'
import { FieldPlacementStep } from './FieldPlacementStep'
import { SignersStep } from './SignersStep'
import { UploadStep } from './UploadStep'
import { useDraftSave, type SaveOutcome } from './useDraftSave'
import { addRecipient, fieldsReducer, recipientsAreValid, removeRecipient, validateRecipients } from './wizard-state'

export interface UploadWizardProps {
  draft: UploadDraft
  ownerHasSavedSignature: boolean
}

type WizardStep = 1 | 2 | 3

const STALE_MESSAGE = 'Someone changed this draft. Reload it to see the latest, then make your changes again.'
const SAVE_FAILED_MESSAGE = 'Your changes could not be saved. Check your connection and try again.'

/** Where a returning owner should land: the first step that still has something to do. */
function firstOpenStep(draft: UploadDraft): WizardStep {
  if (!draft.originalPdfPath) return 1
  if (draft.recipients.length === 0) return 2
  return 3
}

/**
 * The guided screen for preparing an uploaded document: upload, who signs, place fields.
 * Steps 4 and 5 (sign your part, review and send) arrive in the next release, so they are listed
 * as "coming next" and cannot be reached.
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
  const [finished, setFinished] = useState(false)

  // Saves go one after another, so each one carries the time the one before it produced.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = queueRef.current.then(task, task)
    queueRef.current = next.catch(() => undefined)
    return next
  }

  function interpret(result: ActionResult<{ draft: UploadDraft }>): SaveOutcome {
    if (!result.error && result.data?.draft) {
      draftRef.current = result.data.draft
      setDraft(result.data.draft)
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
          await saveDraftFields({ draftId: draftRef.current.id, expectedUpdatedAt: draftRef.current.updatedAt, fields: value })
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
          await saveDraftRecipients({ draftId: draftRef.current.id, expectedUpdatedAt: draftRef.current.updatedAt, recipients: value })
        )
      ),
  })

  /** The server's copy replaces what is on screen. */
  function adoptDraft(next: UploadDraft): void {
    draftRef.current = next
    setDraft(next)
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
      setFinished(false)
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

  async function leaveFields(next: WizardStep | 'done'): Promise<void> {
    if (!(await fieldsSave.flush())) return
    if (next === 'done') setFinished(true)
    else setStep(next)
  }

  function handleRemove(key: string): void {
    const result = removeRecipient(recipients, fields, key)
    setRecipients(result.recipients)
    dispatchFields({ type: 'reset', fields: result.fields })
  }

  const saving = recipientsSave.status === 'saving' || fieldsSave.status === 'saving'
  const saveError = recipientsSave.status === 'error' ? recipientsSave.error : fieldsSave.status === 'error' ? fieldsSave.error : null
  const unsavedInvalid = step === 2 && recipientsSave.dirty && !recipientsValid && recipients.length > 0
  const showSaveLine = step >= 2 && !finished

  const stepStatus = (index: number): 'done' | 'active' | 'upcoming' => {
    if (finished && index <= 2) return 'done'
    if (index < step - 1) return 'done'
    if (index === step - 1) return 'active'
    return 'upcoming'
  }
  const steps = [
    { label: 'Upload', status: stepStatus(0) },
    { label: 'Who signs', status: stepStatus(1) },
    { label: 'Place fields', status: stepStatus(2) },
    { label: 'Sign your part (coming next)', status: 'upcoming' as const },
    { label: 'Review and send (coming next)', status: 'upcoming' as const },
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

          {finished ? (
            <div className="flex flex-col gap-4">
              <Alert tone="success" title="Your draft is ready">
                Your people and fields are saved. Signing your part and sending it to be signed come in the next update.
              </Alert>
              <div className="flex flex-wrap gap-3">
                <LinkButton href="/documents-to-sign" variant="primary">
                  Back to Documents to Sign
                </LinkButton>
                <Button variant="secondary" onClick={() => setFinished(false)}>
                  Edit Fields
                </Button>
              </div>
            </div>
          ) : step === 1 ? (
            <UploadStep
              draft={draft}
              fieldCount={fields.length}
              onFileReplaced={adoptDraft}
              onDetailsSaved={(next) => {
                draftRef.current = next
                setDraft(next)
              }}
              onStale={() => setStale(true)}
              onContinue={goToSigners}
            />
          ) : step === 2 ? (
            <SignersStep
              brand={draft.brand}
              recipients={recipients}
              fields={fields}
              onChange={setRecipients}
              onRemove={handleRemove}
              onBack={() => void leaveSigners(1)}
              onContinue={() => {
                if (Object.keys(validateRecipients(recipients)).length === 0) void leaveSigners(3)
              }}
            />
          ) : (
            <FieldPlacementStep
              draft={draft}
              recipients={recipients}
              fields={fields}
              ownerHasSavedSignature={ownerHasSavedSignature}
              onFieldsAction={dispatchFields}
              onBack={() => void leaveFields(2)}
              onContinue={() => void leaveFields('done')}
              continuing={fieldsSave.status === 'saving'}
            />
          )}
        </div>
      </div>
    </div>
  )
}
