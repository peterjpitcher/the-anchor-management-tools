'use client'

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, Button, Card, Field, Input, Select, Spinner, SubHeading, Switch } from '@/ds'
import { checkDraftFields, SIGNER_COLOUR_CLASSES } from '@/lib/signing/uploads/fields'
import {
  OWNER_RECIPIENT_KEY,
  TEXT_FIELD_PRESETS,
  UPLOAD_FIELD_TYPES,
  type DraftField,
  type DraftRecipient,
  type UploadDraft,
  type UploadFieldType,
} from '@/lib/signing/uploads/types'
import { FIELD_TYPE_LABEL } from '@/lib/signing/uploads/field-labels'
import type { SigningBrand } from '@/lib/signing/types'
import { FieldCanvas } from '../FieldCanvas'
import { PdfPagesLazy } from '../PdfPagesLazy'
import { usePdfBytes } from '../usePdfBytes'
import { BRAND_LABEL } from './UploadStep'
import {
  describeFieldsFor,
  recipientDisplayName,
  signerColourName,
  type FieldsAction,
} from './wizard-state'
import { WORKSPACE_DOCUMENT_PANE, WORKSPACE_GRID, WORKSPACE_SETTINGS_PANE } from './workspace-layout'

const DESKTOP_QUERY = '(min-width: 1024px)'
const OTHER_LABEL = '__other__'
const MAX_PAGE_WIDTH = 880
const MIN_PAGE_WIDTH = 320

/** True from the `lg` breakpoint up. Where matchMedia does not exist (tests, the server) it says yes. */
function useIsDesktop(): boolean {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined
      const query = window.matchMedia(DESKTOP_QUERY)
      query.addEventListener('change', notify)
      return () => query.removeEventListener('change', notify)
    },
    () => (typeof window === 'undefined' || typeof window.matchMedia !== 'function' ? true : window.matchMedia(DESKTOP_QUERY).matches),
    () => true
  )
}

/** The width of an element, kept up to date. Falls back to `fallback` where nothing can measure. */
function useElementWidth(fallback: number): { ref: React.RefObject<HTMLDivElement | null>; width: number } {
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
  return { ref, width }
}

interface FieldPlacementStepProps {
  draft: UploadDraft
  recipients: DraftRecipient[]
  fields: DraftField[]
  ownerHasSavedSignature: boolean
  onFieldsAction: (action: FieldsAction) => void
  onBack: () => void
  onContinue: () => void
  continuing?: boolean
}

/** Step 3: put the signatures, dates, names and extra boxes on the pages. */
export function FieldPlacementStep(props: FieldPlacementStepProps): React.JSX.Element {
  const desktop = useIsDesktop()
  const { draft, recipients, fields, ownerHasSavedSignature, onBack, onContinue, continuing } = props

  const problems = useMemo(
    () => checkDraftFields({ fields, recipients, pageCount: draft.pageCount ?? 0, ownerHasSavedSignature }),
    [fields, recipients, draft.pageCount, ownerHasSavedSignature]
  )
  const blocking = problems.filter((problem) => problem.blocking)
  const warnings = problems.filter((problem) => !problem.blocking)

  if (!desktop) {
    return (
      <Card>
        <div className="flex flex-col gap-4">
          <SubHeading as="h3" className="text-base">Step 3: Place the fields</SubHeading>
          <Alert tone="info" title="Placing fields needs a larger screen">
            Open this draft on a laptop or desktop computer to place the fields. Your people and file are saved.
          </Alert>
          <div className="flex justify-start">
            <Button variant="secondary" onClick={onBack}>
              Back to Who Signs
            </Button>
          </div>
        </div>
      </Card>
    )
  }

  return (
    <Card>
      <div className="flex flex-col gap-5">
        <div>
          <SubHeading as="h3" className="text-base">Step 3: Place the fields</SubHeading>
          <p className="mt-1 text-ui text-text-muted">
            Pick who a field is for and what it is, then click on the page where it should go. Every signer needs a signature.
          </p>
        </div>

        <PlacementWorkspace {...props} />

        {blocking.length > 0 && (
          <Alert tone="danger" title="Before you continue">
            <ul className="list-disc pl-5">
              {blocking.map((problem, index) => (
                <li key={`${problem.recipientKey ?? 'all'}-${problem.fieldId ?? index}-${index}`}>{problem.message}</li>
              ))}
            </ul>
          </Alert>
        )}
        {warnings.length > 0 && (
          <Alert tone="warning" title="Worth a look">
            <ul className="list-disc pl-5">
              {warnings.map((problem, index) => (
                <li key={`${problem.recipientKey ?? 'all'}-${index}`}>{problem.message}</li>
              ))}
            </ul>
          </Alert>
        )}

        <div className="flex justify-between gap-3">
          <Button variant="secondary" onClick={onBack}>
            Back
          </Button>
          <Button onClick={onContinue} disabled={blocking.length > 0} loading={continuing}>
            Continue
          </Button>
        </div>
      </div>
    </Card>
  )
}

function PlacementWorkspace({ draft, recipients, fields, onFieldsAction }: FieldPlacementStepProps): React.JSX.Element {
  const [forKey, setForKey] = useState<string>(recipients[0]?.key ?? OWNER_RECIPIENT_KEY)
  const [activeType, setActiveType] = useState<UploadFieldType | null>(null)
  const [labelChoice, setLabelChoice] = useState<string>(TEXT_FIELD_PRESETS[0])
  const [customLabel, setCustomLabel] = useState('')
  const [requiredNext, setRequiredNext] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const brand: SigningBrand = draft.brand
  const bytes = usePdfBytes(`/api/signing/uploads/${draft.id}/file${draft.originalSha256 ? `?v=${draft.originalSha256}` : ''}`)
  const column = useElementWidth(MAX_PAGE_WIDTH)
  const pageWidth = Math.max(MIN_PAGE_WIDTH, Math.min(column.width, MAX_PAGE_WIDTH))

  const people = useMemo(
    () => [
      { value: OWNER_RECIPIENT_KEY, label: `You (${BRAND_LABEL[brand]})` },
      ...recipients.map((recipient) => ({ value: recipient.key, label: recipientDisplayName(recipient) })),
    ],
    [recipients, brand]
  )
  // The person picked may have been removed on the step before: fall back to the first signer.
  const effectiveKey = people.some((person) => person.value === forKey) ? forKey : (people[1]?.value ?? OWNER_RECIPIENT_KEY)

  const labelOptions = [
    ...TEXT_FIELD_PRESETS.map((preset) => ({ value: preset, label: preset })),
    { value: OTHER_LABEL, label: 'Another label...' },
  ]
  const effectiveLabel = labelChoice === OTHER_LABEL ? customLabel.trim() : labelChoice
  const textNeedsLabel = activeType === 'text' && !effectiveLabel

  const tool =
    activeType && !textNeedsLabel
      ? { type: activeType, recipientKey: effectiveKey, label: activeType === 'text' ? effectiveLabel : null }
      : null

  const selected = fields.find((field) => field.id === selectedId) ?? null

  function place(field: DraftField): void {
    const placed: DraftField = {
      ...field,
      label: field.type === 'text' ? (field.label?.trim() ? field.label : effectiveLabel || null) : null,
      required: field.type === 'signature' ? true : requiredNext,
    }
    onFieldsAction({ type: 'add', field: placed })
    setSelectedId(placed.id)
    // One click, one field: the next field is a fresh choice, so nothing is placed by accident.
    setActiveType(null)
  }

  function remove(id: string): void {
    onFieldsAction({ type: 'delete', id })
    setSelectedId((current) => (current === id ? null : current))
  }

  return (
    <div className={`${WORKSPACE_GRID} lg:grid-cols-[18rem_minmax(0,1fr)]`}>
      <div className={WORKSPACE_SETTINGS_PANE}>
        <Field label="Who is the field for?">
          <Select value={effectiveKey} options={people} onChange={(event) => setForKey(event.target.value)} />
        </Field>

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium uppercase tracking-wider text-text-muted">What goes there?</span>
          <div className="grid grid-cols-2 gap-2">
            {UPLOAD_FIELD_TYPES.map((type) => (
              <Button
                key={type}
                variant={activeType === type ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={activeType === type}
                onClick={() => setActiveType((current) => (current === type ? null : type))}
              >
                {FIELD_TYPE_LABEL[type]}
              </Button>
            ))}
          </div>
        </div>

        {activeType === 'text' && (
          <div className="flex flex-col gap-3">
            <Field label="Label" hint="The person sees this above the box.">
              <Select value={labelChoice} options={labelOptions} onChange={(event) => setLabelChoice(event.target.value)} />
            </Field>
            {labelChoice === OTHER_LABEL && (
              <Field label="Your label">
                <Input value={customLabel} maxLength={80} onChange={(event) => setCustomLabel(event.target.value)} />
              </Field>
            )}
          </div>
        )}

        {activeType !== 'signature' && (
          <Switch
            label="They must fill this in"
            checked={requiredNext}
            onChange={setRequiredNext}
          />
        )}
        {activeType === 'signature' && <p className="text-xs text-text-soft">Signatures are always required.</p>}

        {tool ? (
          <Alert tone="info" size="sm">
            {`Click on the page to place the ${FIELD_TYPE_LABEL[tool.type].toLowerCase()} field.`}
          </Alert>
        ) : textNeedsLabel ? (
          <Alert tone="warning" size="sm">
            Type a label for the text box first.
          </Alert>
        ) : (
          <p className="text-xs text-text-soft">Choose a field type, then click on the page.</p>
        )}

        {selected && (
          <div className="flex flex-col gap-3 rounded-default border border-border p-3">
            <p className="text-ui font-semibold text-text">{`Selected: ${FIELD_TYPE_LABEL[selected.type]}, page ${selected.page}`}</p>
            <Field label="For">
              <Select
                value={selected.recipientKey}
                options={people}
                onChange={(event) => onFieldsAction({ type: 'reassign', id: selected.id, recipientKey: event.target.value })}
              />
            </Field>
            {selected.type === 'text' && (
              <Field label="Label">
                <Input
                  value={selected.label ?? ''}
                  maxLength={80}
                  onChange={(event) => onFieldsAction({ type: 'relabel', id: selected.id, label: event.target.value })}
                />
              </Field>
            )}
            <Switch
              label="They must fill this in"
              checked={selected.required}
              disabled={selected.type === 'signature'}
              onChange={(required) => onFieldsAction({ type: 'setRequired', id: selected.id, required })}
            />
            <Button variant="danger" size="sm" onClick={() => remove(selected.id)}>
              Delete Field
            </Button>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium uppercase tracking-wider text-text-muted">Who has what</span>
          <ul className="flex flex-col gap-2">
            {people.map((person) => {
              const colour = SIGNER_COLOUR_CLASSES[signerColourName(recipients, person.value)]
              return (
                <li key={person.value} className="flex items-start gap-2 text-xs text-text-muted">
                  <span className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${colour.dot}`} aria-hidden="true" />
                  <span>
                    <span className="font-semibold text-text">{person.label}</span>
                    {`: ${describeFieldsFor(fields, person.value)}`}
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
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
            width={pageWidth}
            renderOverlay={(page, pixelSize) => (
              <FieldCanvas
                pageSize={pixelSize}
                page={page.page}
                fields={fields.filter((field) => field.page === page.page)}
                recipients={recipients}
                selectedId={selectedId}
                tool={tool}
                onPlace={place}
                onChange={(field) => onFieldsAction({ type: 'change', field })}
                onSelect={setSelectedId}
                onDelete={remove}
              />
            )}
          />
        )}
      </div></div>
    </div>
  )
}
