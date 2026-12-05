'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Checkbox, Field, FileButton, Icon, Input, Spinner, SubHeading, toast } from '@/ds'
import { getMySavedSignature, saveMySignatureImage } from '@/app/actions/signing-upload-signature'
import { signOwnerPart } from '@/app/actions/signing-upload-send'
import { formatDateTimeInLondon } from '@/lib/dateUtils'
import { FIELD_TYPE_LABEL } from '@/lib/signing/uploads/field-labels'
import { formatUploadSignedDate } from '@/lib/signing/uploads/dates'
import { MAX_SIGNATURE_IMAGE_BYTES, MAX_TEXT_VALUE_LENGTH } from '@/lib/signing/uploads/limits'
import { OWNER_RECIPIENT_KEY, type DraftField, type UploadDraft } from '@/lib/signing/uploads/types'
import { uploadedOwnerAgreementText } from '@/lib/signing/uploads/wording'
import { cn } from '@/lib/utils'
import { fractionToPixels } from '../canvas-math'
import { PdfPagesLazy } from '../PdfPagesLazy'
import { WORKSPACE_DOCUMENT_PANE, WORKSPACE_GRID, WORKSPACE_SETTINGS_PANE } from './workspace-layout'
import { usePdfBytes } from '../usePdfBytes'

const MAX_PAGE_WIDTH = 880
const MIN_PAGE_WIDTH = 320
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg']

/** The width of an element, kept up to date. Falls back to `fallback` where nothing can measure. */
export function useColumnWidth(fallback: number): { ref: React.RefObject<HTMLDivElement | null>; width: number } {
  const ref = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(fallback)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = (): void => {
      const next = Math.round(element.getBoundingClientRect().width)
      if (next > 0) setWidth(next)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return { ref, width: Math.max(MIN_PAGE_WIDTH, Math.min(width, MAX_PAGE_WIDTH)) }
}

/** What each of the owner's fields is called in the list on the left. */
function ownerFieldName(field: DraftField): string {
  if (field.type === 'text') return field.label?.trim() || 'Text'
  return FIELD_TYPE_LABEL[field.type]
}

export interface SignPartStepProps {
  draft: UploadDraft
  /** Why a sign-off that existed is gone ("you changed the fields"), or null. */
  clearedNotice: string | null
  /** The draft as the server now has it, signed off. The wizard adopts it and moves on. */
  onSigned: (draft: UploadDraft) => void
  /** The draft changed under the owner: the wizard shows its own reload banner. */
  onStale: () => void
  onBack: () => void
  /** Send said the sign-off is out of date: show the form even though a sign-off is still stored. */
  forceSign?: boolean
  /** Already signed and nothing has changed: carry on to the review. */
  onContinue: () => void
}

interface SavedState {
  hasSignature: boolean
  previewUrl: string | null
}

/**
 * Step 4: the owner signs his own part. His saved signature image goes into each of his signature
 * fields on the page, he fills his own text and tick fields, types his full name and ticks the
 * agreement. `Sign Your Part` writes all of it in one server action; nothing here counts as signed
 * until the server says so.
 */
export function SignPartStep({ draft, clearedNotice, forceSign = false, onSigned, onStale, onBack, onContinue }: SignPartStepProps): React.JSX.Element {
  const ownerFields = useMemo(
    () => draft.fields.filter((field) => field.recipientKey === OWNER_RECIPIENT_KEY).sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x),
    [draft.fields]
  )
  const needsImage = ownerFields.some((field) => field.type === 'signature')
  const agreementText = uploadedOwnerAgreementText(draft.title)
  const today = formatUploadSignedDate(new Date())

  const [saved, setSaved] = useState<SavedState | null>(null)
  const [savedError, setSavedError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)

  const [typedName, setTypedName] = useState('')
  const [agreed, setAgreed] = useState(false)
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(ownerFields.filter((field) => field.type === 'text' || field.type === 'checkbox').map((field) => [field.id, field.value ?? '']))
  )
  const [currentId, setCurrentId] = useState<string | null>(ownerFields[0]?.id ?? null)
  const [signing, setSigning] = useState(false)
  const [signError, setSignError] = useState<string | null>(null)

  const loadSaved = useCallback(async (): Promise<void> => {
    setSavedError(null)
    try {
      const result = await getMySavedSignature()
      if (result.error || !result.data) {
        setSavedError(result.error ?? 'Your saved signature could not be loaded.')
        return
      }
      setSaved({ hasSignature: result.data.hasSignature, previewUrl: result.data.previewUrl })
    } catch {
      setSavedError('Your saved signature could not be loaded.')
    }
  }, [])

  useEffect(() => {
    if (needsImage) void loadSaved()
  }, [needsImage, loadSaved])

  const bytes = usePdfBytes(`/api/signing/uploads/${draft.id}/file${draft.originalSha256 ? `?v=${draft.originalSha256}` : ''}`)
  const column = useColumnWidth(MAX_PAGE_WIDTH)

  async function onFiles(files: File[]): Promise<void> {
    const file = files[0]
    if (!file) return
    setUploadError(null)
    if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
      setUploadError('Choose a PNG or JPEG image.')
      return
    }
    if (file.size > MAX_SIGNATURE_IMAGE_BYTES) {
      setUploadError('That image is over 2 MB. Choose a smaller one.')
      return
    }
    setUploading(true)
    try {
      const body = new FormData()
      body.set('file', file)
      const result = await saveMySignatureImage(body)
      if (result.error || !result.data) {
        setUploadError(result.error ?? 'The signature could not be saved. Try again.')
        return
      }
      setSaved({ hasSignature: true, previewUrl: result.data.previewUrl })
      toast.success('Signature saved for next time')
    } catch {
      setUploadError('The signature could not be saved. Try again.')
    } finally {
      setUploading(false)
    }
  }

  const missing: string[] = []
  if (needsImage && !saved?.hasSignature) missing.push('Add your signature image.')
  for (const field of ownerFields) {
    if (!field.required) continue
    if (field.type === 'text' && !(values[field.id] ?? '').trim()) missing.push(`Fill in "${ownerFieldName(field)}".`)
    if (field.type === 'checkbox' && values[field.id] !== 'true') missing.push(`Tick the box on page ${field.page}.`)
  }
  if (typedName.trim().length < 2) missing.push('Type your full name.')
  if (!agreed) missing.push('Tick the agreement.')

  function goToField(id: string): void {
    setCurrentId(id)
    if (typeof document === 'undefined') return
    const element = document.querySelector(`[data-owner-field="${id}"]`)
    if (element && typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  function nextField(): void {
    if (ownerFields.length === 0) return
    const index = ownerFields.findIndex((field) => field.id === currentId)
    goToField(ownerFields[(index + 1) % ownerFields.length].id)
  }

  async function sign(): Promise<void> {
    setSignError(null)
    setSigning(true)
    try {
      const sent: Record<string, string> = {}
      for (const field of ownerFields) {
        if (field.type === 'text') sent[field.id] = (values[field.id] ?? '').trim()
        if (field.type === 'checkbox') sent[field.id] = values[field.id] === 'true' ? 'true' : 'false'
      }
      const result = await signOwnerPart({
        draftId: draft.id,
        expectedUpdatedAt: draft.updatedAt,
        typedName: typedName.trim(),
        agreed: true,
        agreedText: agreementText,
        values: sent,
      })
      if (result.error || !result.data) {
        if (result.code === 'stale') onStale()
        setSignError(result.error?.trim() ? result.error : 'Your signature was not saved. Nothing has been signed. Try again.')
        return
      }
      toast.success('Your part is signed')
      onSigned(result.data.draft)
    } catch {
      setSignError('Your signature was not saved. Nothing has been signed. Check your connection and try again.')
    } finally {
      setSigning(false)
    }
  }

  if (draft.ownerSignature && !forceSign) {
    return (
      <Card>
        <div className="flex flex-col gap-4">
          <SubHeading as="h3" className="text-base">Step 4: Sign your part</SubHeading>
          <Alert tone="success" title="You have signed your part">
            {`Signed as ${draft.ownerSignature.typedName} on ${formatDateTimeInLondon(draft.ownerSignature.signedAt, {
              day: 'numeric',
              month: 'short',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            })}. If you change the file, the people or the fields, you will need to sign again.`}
          </Alert>
          <div className="flex justify-between gap-3">
            <Button variant="secondary" onClick={onBack}>
              Back
            </Button>
            <Button onClick={onContinue}>Continue to Review</Button>
          </div>
        </div>
      </Card>
    )
  }

  return (
    <Card>
      <div className="flex flex-col gap-5">
        <div>
          <SubHeading as="h3" className="text-base">Step 4: Sign your part</SubHeading>
          <p className="mt-1 text-ui text-text-muted">
            You sign first. Your boxes are highlighted on the pages. When you press Sign Your Part, your signature is
            put in place and the document is ready to send.
          </p>
        </div>

        {clearedNotice && (
          <Alert tone="warning" title="Your earlier signature was cleared">
            {clearedNotice}
          </Alert>
        )}

        <div className={`${WORKSPACE_GRID} lg:grid-cols-[20rem_minmax(0,1fr)]`}>
          <div className={WORKSPACE_SETTINGS_PANE}>
            {ownerFields.length > 0 && (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium uppercase tracking-wider text-text-muted">Your boxes</span>
                <ul className="flex flex-col gap-1">
                  {ownerFields.map((field) => (
                    <li key={field.id}>
                      <Button
                        variant={currentId === field.id ? 'primary' : 'secondary'}
                        size="sm"
                        className="w-full justify-between"
                        aria-current={currentId === field.id ? 'true' : undefined}
                        onClick={() => goToField(field.id)}
                      >
                        <span>{ownerFieldName(field)}</span>
                        <span className="text-xs">{`Page ${field.page}`}</span>
                      </Button>
                    </li>
                  ))}
                </ul>
                <Button variant="secondary" size="sm" onClick={nextField}>
                  Next Box
                </Button>
              </div>
            )}

            {needsImage && (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium uppercase tracking-wider text-text-muted">Your signature</span>
                {savedError && (
                  <Alert tone="danger" title="Could not load your signature" size="sm">
                    <p>{savedError}</p>
                    <div className="mt-2">
                      <Button size="sm" variant="secondary" onClick={() => void loadSaved()}>
                        Try Again
                      </Button>
                    </div>
                  </Alert>
                )}
                {!saved && !savedError && (
                  <div className="flex items-center gap-2 text-ui text-text-muted">
                    <Spinner size="sm" />
                    <span>Loading your signature...</span>
                  </div>
                )}
                {saved?.hasSignature && saved.previewUrl && (
                  <div className="rounded-default border border-border bg-surface p-3">
                    <img src={saved.previewUrl} alt="Your saved signature" className="max-h-16 max-w-full" />
                  </div>
                )}
                {saved && !saved.hasSignature && (
                  <p className="text-ui text-text">You have no saved signature yet. Upload a PNG or JPEG of it now. It is kept for next time.</p>
                )}
                {uploadError && <Alert tone="danger" size="sm">{uploadError}</Alert>}
                {saved && (
                  <div>
                    <FileButton accept="image/png,image/jpeg" onFiles={(files) => void onFiles(files)} loading={uploading} variant="secondary" size="sm">
                      {saved.hasSignature ? 'Replace Signature' : 'Upload Signature'}
                    </FileButton>
                  </div>
                )}
              </div>
            )}

            {ownerFields.some((field) => field.type === 'text') && (
              <div className="flex flex-col gap-3">
                {ownerFields
                  .filter((field) => field.type === 'text')
                  .map((field) => (
                    <Field key={field.id} label={`${ownerFieldName(field)}${field.required ? ' (required)' : ''}`}>
                      <Input
                        value={values[field.id] ?? ''}
                        maxLength={MAX_TEXT_VALUE_LENGTH}
                        onFocus={() => setCurrentId(field.id)}
                        onChange={(event) => setValues((current) => ({ ...current, [field.id]: event.target.value }))}
                      />
                    </Field>
                  ))}
              </div>
            )}

            {ownerFields.some((field) => field.type === 'checkbox') && (
              <div className="flex flex-col gap-2">
                {ownerFields
                  .filter((field) => field.type === 'checkbox')
                  .map((field) => (
                    <Checkbox
                      key={field.id}
                      label={`Tick box on page ${field.page}${field.required ? ' (required)' : ''}`}
                      checked={values[field.id] === 'true'}
                      onChange={(checked) => {
                        setCurrentId(field.id)
                        setValues((current) => ({ ...current, [field.id]: checked ? 'true' : 'false' }))
                      }}
                    />
                  ))}
              </div>
            )}

            <Field label="Your full name" hint="Typed as your signature record.">
              <Input value={typedName} maxLength={200} autoComplete="name" onChange={(event) => setTypedName(event.target.value)} />
            </Field>

            <Checkbox label={agreementText} checked={agreed} onChange={setAgreed} />

            {signError && (
              <Alert tone="danger" title="Not signed">
                {signError}
              </Alert>
            )}
            {missing.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-text-muted">
                {missing.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            <Button onClick={() => void sign()} disabled={missing.length > 0} loading={signing}>
              Sign Your Part
            </Button>
          </div>

          <div className={WORKSPACE_DOCUMENT_PANE} data-document-pane><div ref={column.ref}>
            {bytes.error ? (
              <Alert tone="danger" title="The document could not be shown">
                {bytes.error}
              </Alert>
            ) : bytes.loading || !bytes.data ? (
              <div className="flex items-center gap-2 py-10 text-ui text-text-muted">
                <Spinner />
                <span>Loading the document...</span>
              </div>
            ) : (
              <PdfPagesLazy
                data={bytes.data}
                pages={draft.pages}
                width={column.width}
                renderOverlay={(page, pixelSize) => (
                  <div className="absolute inset-0">
                    {ownerFields
                      .filter((field) => field.page === page.page)
                      .map((field) => {
                        const box = fractionToPixels(field, pixelSize)
                        const current = field.id === currentId
                        return (
                          <div
                            key={field.id}
                            role="button"
                            tabIndex={0}
                            data-owner-field={field.id}
                            aria-label={`${ownerFieldName(field)}, page ${field.page}`}
                            onClick={() => setCurrentId(field.id)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                setCurrentId(field.id)
                              }
                            }}
                            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
                            className={cn(
                              'absolute flex items-center justify-center overflow-hidden rounded-sm border-2 border-dashed bg-primary-soft/40 px-1 text-xs text-text',
                              current ? 'border-primary ring-2 ring-primary' : 'border-primary-border'
                            )}
                          >
                            {field.type === 'signature' &&
                              (saved?.hasSignature && saved.previewUrl ? (
                                <img src={saved.previewUrl} alt="Your signature" className="max-h-full max-w-full object-contain" />
                              ) : (
                                <span className="text-text-muted">Your signature</span>
                              ))}
                            {field.type === 'full_name' && <span className="truncate">{typedName.trim() || 'Your name'}</span>}
                            {field.type === 'date_signed' && <span className="truncate">{today}</span>}
                            {field.type === 'text' && <span className="truncate">{(values[field.id] ?? '').trim() || ownerFieldName(field)}</span>}
                            {field.type === 'checkbox' && (values[field.id] === 'true' ? <Icon name="check" size={14} /> : null)}
                          </div>
                        )
                      })}
                  </div>
                )}
              />
            )}
          </div></div>
        </div>

        <div className="flex justify-start">
          <Button variant="secondary" onClick={onBack}>
            Back
          </Button>
        </div>
      </div>
    </Card>
  )
}
