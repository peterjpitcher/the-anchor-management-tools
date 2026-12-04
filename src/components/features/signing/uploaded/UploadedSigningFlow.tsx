'use client'

import { useEffect, useRef, useState } from 'react'
import { formatUploadSignedDate } from '@/lib/signing/uploads/dates'
import { MAX_TEXT_VALUE_LENGTH } from '@/lib/signing/uploads/limits'
import type { UploadedSigningModel } from '@/lib/signing/uploads/signer-model'
import type { PageGeometry, SignerField } from '@/lib/signing/uploads/types'
import { cn } from '@/lib/utils'
import { FittedImage, FittedText } from './FittedText'
import { PdfPagesLazy } from './PdfPagesLazy'
import { SignaturePad } from './SignaturePad'
import type { UploadedSigningChrome } from './signing-chrome'
import { TextFieldBox } from './TextFieldBox'
import { TypedSignaturePreview } from './TypedSignaturePreview'
import {
  FINISH_PANEL_ID,
  NAME_INPUT_ID,
  SIGNATURE_PANEL_ID,
  fieldElementId,
  fieldLabelOf,
  useUploadedSigning,
  type SignatureChoice,
  type UploadedSigningFlow as FlowState,
} from './useUploadedSigning'

/**
 * The signer's page for an uploaded document: the same body for The Anchor and Orange Jelly.
 * It draws the document, the person's own boxes on it, the bar that counts what is left, the
 * signature chooser and the last panel. Every control and colour comes from `chrome`, so this
 * file holds no brand class (the guest tokens are barred outside the guest folder).
 *
 * Boxes on the document: a signature, a text box and a tick box are tapped to use. The date
 * and the full name fill themselves and are shown as such, never as something to type.
 */

/** The widest the page column is drawn. */
const MAX_PAGE_WIDTH = 820
const MIN_PAGE_WIDTH = 240

interface Props {
  model: UploadedSigningModel
  chrome: UploadedSigningChrome
}

function useContainerWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    function measure(): void {
      if (!element) return
      const measured = element.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : MAX_PAGE_WIDTH)
      setWidth(Math.round(measured))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return width > 0 ? Math.min(MAX_PAGE_WIDTH, Math.max(MIN_PAGE_WIDTH, width)) : 0
}

export function UploadedSigningFlow({ model, chrome }: Props): React.JSX.Element {
  const { Alert } = chrome
  const t = (titleCase: string, sentenceCase: string): string => (chrome.titleCase ? titleCase : sentenceCase)

  if (model.phase === 'blocked') {
    return (
      <Alert tone="warning" title="There is nothing to sign here">
        {model.blockedMessage}
      </Alert>
    )
  }
  if (model.phase === 'signed') {
    return (
      <Alert tone="success" role="status" title={t('Signed, Thank You', 'Signed, thank you')}>
        You have signed this document. We will email you the finished copy once everyone has signed. You do not need
        to do anything else.
      </Alert>
    )
  }
  if (model.phase === 'declined') {
    return (
      <Alert tone="info" role="status" title="Declined">
        We have recorded that you declined this document and let the team know. Nothing has been signed.
      </Alert>
    )
  }
  return <SigningSession model={model} chrome={chrome} />
}

function SigningSession({ model, chrome }: Props): React.JSX.Element {
  const flow = useUploadedSigning(model)
  const { Alert, Button, Card, Checkbox, Input, Note, Textarea, classes } = chrome
  const t = (titleCase: string, sentenceCase: string): string => (chrome.titleCase ? titleCase : sentenceCase)
  const containerRef = useRef<HTMLDivElement>(null)
  const pageWidth = useContainerWidth(containerRef)
  const [viewerError, setViewerError] = useState<string | null>(null)

  // Next, a tap on a signature box and a refused signing all ask the page to scroll somewhere.
  useEffect(() => {
    if (!flow.scrollTarget) return
    const element = document.getElementById(flow.scrollTarget.id)
    if (!element) return
    element.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    element.focus?.({ preventScroll: true })
  }, [flow.scrollTarget])

  if (flow.phase === 'signed') {
    return (
      <Alert tone="success" role="status" title={t('Signed, Thank You', 'Signed, thank you')}>
        {flow.completed
          ? 'Everyone has now signed. The finished copy is on its way to you by email.'
          : 'We will email you the finished copy once everyone has signed. You do not need to do anything else.'}
      </Alert>
    )
  }
  if (flow.phase === 'declined') {
    return (
      <Alert tone="info" role="status" title="Declined">
        We have recorded that you declined this document and let the team know. Nothing has been signed.
      </Alert>
    )
  }

  const countText =
    flow.remaining === 0
      ? 'Everything is filled in'
      : flow.remaining === 1
        ? '1 thing to complete'
        : `${flow.remaining} things to complete`
  const loadFailure = flow.bytes.error ?? (flow.fieldsState === 'error' ? flow.loadError : null)

  function renderOverlay(page: PageGeometry): React.ReactNode {
    return flow.fields
      .filter((field) => field.page === page.page)
      .map((field) => <FieldOverlay key={field.id} field={field} flow={flow} chrome={chrome} />)
  }

  return (
    <div className="flex flex-col gap-4">
      {model.message ? (
        <Alert tone="info" role="status" title={`Message from ${model.senderName}`}>
          {model.message}
        </Alert>
      ) : null}

      <Note>
        Read the document. Boxes marked with a star (*) must be filled in. Tap a box to fill it in, or press Next and
        we will take you to each one.
      </Note>

      {loadFailure ? (
        <Alert tone="danger" role="alert" title="We could not open the document">
          <div className="flex flex-col gap-2">
            <span>{loadFailure}</span>
            <span>Please check your connection and reload this page. Nothing you have done here has been signed.</span>
            <div>
              <Button variant="secondary" onClick={() => window.location.reload()}>
                {t('Reload This Page', 'Reload this page')}
              </Button>
            </div>
          </div>
        </Alert>
      ) : flow.bytes.loading ? (
        <Note role="status">Loading the document</Note>
      ) : null}

      {viewerError ? (
        <Alert tone="danger" role="alert">
          {viewerError}
        </Alert>
      ) : null}

      <div ref={containerRef} className="w-full" data-testid="document-column">
        {flow.bytes.data && pageWidth > 0 ? (
          <PdfPagesLazy
            data={flow.bytes.data}
            pages={model.pages}
            width={pageWidth}
            renderOverlay={renderOverlay}
            onLoadError={setViewerError}
          />
        ) : null}
      </div>

      {flow.hasSignatureFields ? <SignaturePanel flow={flow} chrome={chrome} /> : null}

      <Card id={FINISH_PANEL_ID} title={t('Finish and Sign', 'Finish and sign')}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            void flow.submit()
          }}
        >
          <Input
            id={NAME_INPUT_ID}
            label="Your full legal name"
            hint="We print this on the document beside your signature and keep it with the record."
            autoComplete="name"
            value={flow.typedName}
            onChange={flow.setTypedName}
            maxLength={MAX_TEXT_VALUE_LENGTH}
          />
          {model.signingForCompany ? (
            <>
              <Input
                id="uploaded-job-title"
                label="Your job title"
                autoComplete="organization-title"
                value={flow.jobTitle}
                onChange={flow.setJobTitle}
                maxLength={MAX_TEXT_VALUE_LENGTH}
              />
              <Checkbox
                id="uploaded-authority"
                label={`I am authorised to sign this for ${model.companyName}.`}
                checked={flow.authorityConfirmed}
                onChange={flow.setAuthorityConfirmed}
              />
            </>
          ) : null}
          <Checkbox id="uploaded-agreed" label={model.agreedText} checked={flow.agreed} onChange={flow.setAgreed} />

          {flow.missing.length > 0 ? <Note id="uploaded-missing">{flow.missingMessage}</Note> : null}
          {flow.error ? (
            <Alert tone="danger" role="alert">
              {flow.error}
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              variant="primary"
              disabled={!flow.canSign || flow.declining}
              loading={flow.busy && !flow.declining}
              aria-describedby={flow.missing.length > 0 ? 'uploaded-missing' : undefined}
            >
              {t('Sign Document', 'Sign document')}
            </Button>
            {!flow.declining ? (
              <Button variant="ghost" onClick={() => flow.setDeclining(true)}>
                {t('I Do Not Want to Sign This', 'I do not want to sign this')}
              </Button>
            ) : null}
          </div>
        </form>
      </Card>

      {flow.declining ? (
        <Card title={t('Decline This Document', 'Decline this document')}>
          <div className="flex flex-col gap-4">
            <Textarea
              id="uploaded-decline-reason"
              label="Reason (optional)"
              hint="We will pass this to the team."
              rows={3}
              maxLength={1000}
              value={flow.declineReason}
              onChange={flow.setDeclineReason}
            />
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="danger" loading={flow.busy} onClick={() => void flow.submitDecline()}>
                Decline
              </Button>
              <Button variant="ghost" onClick={() => flow.setDeclining(false)}>
                {t('Go Back', 'Go back')}
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      <Note fine>
        This link is personal to you and works until {model.expiresOn}. When you sign we record the date and time, your
        internet address, your browser and your approximate location, so there is a clear record of who signed.
      </Note>

      <div className={cn('sticky bottom-0 z-10 flex flex-col gap-2 border-t p-3', classes.bar)}>
        {flow.unsavedLabels.length > 0 ? (
          <Alert tone="warning" role="status">
            We could not save {flow.unsavedLabels.map((label) => `"${label}"`).join(', ')} just now. What you typed is
            still here and will be sent when you sign.
          </Alert>
        ) : null}
        <div className="flex items-center justify-between gap-3">
          <p role="status" aria-live="polite" className="text-sm font-medium">
            {countText}
          </p>
          <Button variant="primary" onClick={flow.next}>
            Next
          </Button>
        </div>
      </div>
    </div>
  )
}

interface FieldOverlayProps {
  field: SignerField
  flow: FlowState
  chrome: UploadedSigningChrome
}

/**
 * What a text, name or date box may take of its height, and the sizes it is shrunk between. Fixed
 * words (the date, the name, "Sign here") have no floor: they scale down with the page until they
 * fit. Only a signer's own typed value stops at the floor and ends in an ellipsis.
 */
const TEXT_HEIGHT_FRACTION = 0.5
const TEXT_MAX_SIZE = 14
const TEXT_LINE_HEIGHT = 1.2

/** The date explanation, said once for the page and once for a screen reader. */
const DATE_EXPLANATION = 'Filled in with the date you sign'

/** One of the person's own boxes, drawn on the page at its stored position. */
function FieldOverlay({ field, flow, chrome }: FieldOverlayProps): React.JSX.Element {
  const { classes } = chrome
  const style = {
    left: `${field.x * 100}%`,
    top: `${field.y * 100}%`,
    width: `${field.width * 100}%`,
    height: `${field.height * 100}%`,
  }
  const label = fieldLabelOf(field)
  const id = fieldElementId(field.id)
  const frame = 'absolute flex items-center overflow-hidden rounded-sm border-2 text-xs font-medium'

  if (field.type === 'date_signed') {
    // Today's date as the stamp will print it (London time), so nothing is cut off and nothing surprises.
    const today = formatUploadSignedDate(new Date())
    return (
      <div
        id={id}
        role="group"
        title={DATE_EXPLANATION}
        aria-label={`${DATE_EXPLANATION}: ${today}`}
        style={style}
        className={cn(frame, 'border-dashed', classes.fieldAuto)}
      >
        <FittedText text={today} heightFraction={TEXT_HEIGHT_FRACTION} maxSize={TEXT_MAX_SIZE} minSize={0} lineHeight={TEXT_LINE_HEIGHT} />
      </div>
    )
  }
  if (field.type === 'full_name') {
    return (
      <div id={id} style={style} className={cn(frame, 'border-dashed', classes.fieldAuto)}>
        <FittedText
          text={flow.typedName.trim() || 'Your full name: filled in from what you type below'}
          heightFraction={TEXT_HEIGHT_FRACTION}
          maxSize={TEXT_MAX_SIZE}
          minSize={0}
          lineHeight={TEXT_LINE_HEIGHT}
        />
      </div>
    )
  }

  const problem = flow.highlightIds.includes(field.id)
  const value = flow.values[field.id] ?? ''
  const isSignature = field.type === 'signature'
  const done = isSignature
    ? flow.signatureReady && flow.choice !== null
    : field.type === 'checkbox'
      ? value === 'true'
      : value.trim().length > 0
  const current = isSignature ? flow.currentKey === 'signature' : flow.currentKey === `field:${field.id}` || flow.editingId === field.id
  const tone = problem ? classes.fieldProblem : current ? classes.fieldCurrent : done ? classes.fieldDone : classes.fieldTodo
  const touch = 'min-h-touch min-w-touch cursor-pointer'

  function activate(): void {
    if (field.type === 'checkbox') flow.toggleCheckbox(field.id)
    else flow.focusSignature()
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activate()
    }
  }

  const required = field.required ? ', required' : ''

  if (field.type === 'text') {
    return <TextFieldBox field={field} flow={flow} chrome={chrome} id={id} style={style} frame={frame} tone={tone} done={done} touch={touch} />
  }

  if (field.type === 'checkbox') {
    return (
      <div
        id={id}
        role="checkbox"
        aria-checked={value === 'true'}
        aria-label={`${label}${required}`}
        tabIndex={0}
        style={style}
        className={cn(frame, 'justify-center border-solid', touch, tone)}
        onClick={activate}
        onKeyDown={onKeyDown}
      >
        <span aria-hidden="true" className="text-sm">
          {value === 'true' ? '\u2713' : field.required ? '*' : ''}
        </span>
      </div>
    )
  }

  // A signature: shows what will be signed once a way has been chosen, sized as the stamp will size it.
  const showTyped = flow.choice === 'typed'
  return (
    <div
      id={id}
      role="button"
      aria-label={done ? 'Your signature, chosen. Tap to change it' : 'Signature, required. Tap to choose how to sign'}
      tabIndex={0}
      style={style}
      className={cn(frame, done ? 'border-solid' : 'border-dashed', 'justify-center', touch, tone)}
      onClick={activate}
      onKeyDown={onKeyDown}
    >
      {showTyped && flow.typedName.trim() ? (
        <TypedSignaturePreview name={flow.typedName} fitToBox className={classes.ink} />
      ) : flow.staged && (flow.choice === 'upload' || flow.choice === 'draw') ? (
        <FittedImage src={flow.staged.previewUrl} alt="" />
      ) : (
        <FittedText text="Sign here *" align="center" heightFraction={TEXT_HEIGHT_FRACTION} maxSize={TEXT_MAX_SIZE} minSize={0} lineHeight={TEXT_LINE_HEIGHT} />
      )}
    </div>
  )
}

function SignaturePanel({ flow, chrome }: { flow: FlowState; chrome: UploadedSigningChrome }): React.JSX.Element {
  const { Alert, Button, Card, FilePicker, Note, classes } = chrome
  const t = (titleCase: string, sentenceCase: string): string => (chrome.titleCase ? titleCase : sentenceCase)
  const options: Array<{ value: SignatureChoice; label: string }> = [
    { value: 'typed', label: t('Type It', 'Type it') },
    { value: 'upload', label: t('Upload an Image', 'Upload an image') },
    { value: 'draw', label: t('Draw It', 'Draw it') },
  ]

  return (
    <Card id={SIGNATURE_PANEL_ID} title={t('Your Signature', 'Your signature')}>
      <div className="flex flex-col gap-4">
        <Note>Choose one way to sign. It is used for every place you need to sign.</Note>
        <div role="group" aria-label="How to sign" className="flex flex-wrap gap-2">
          {options.map((option) => (
            <Button
              key={option.value}
              variant={flow.choice === option.value ? 'primary' : 'secondary'}
              pressed={flow.choice === option.value}
              onClick={() => flow.setChoice(option.value)}
            >
              {option.label}
            </Button>
          ))}
        </div>

        {flow.choice === 'typed' ? (
          <div className="flex flex-col gap-2">
            <Note>Your name, shown like this when you sign:</Note>
            <TypedSignaturePreview
              name={flow.typedName}
              placeholder="Your name"
              className={cn('block text-4xl', classes.ink)}
            />
            {flow.typedName.trim().length < 2 ? (
              <Note>Type your full legal name in the last box below and it will appear here.</Note>
            ) : null}
          </div>
        ) : null}

        {flow.choice === 'upload' ? (
          <div className="flex flex-col gap-2">
            {flow.staged?.style === 'image' ? (
              <>
                <img src={flow.staged.previewUrl} alt="The picture of your signature that you chose" className="max-h-24 w-auto self-start object-contain" />
                <div>
                  <Button variant="secondary" onClick={flow.clearStaged}>
                    {t('Choose Another Image', 'Choose another image')}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <Note>A PNG or JPEG picture of your signature, up to 2 MB.</Note>
                <div>
                  <FilePicker accept="image/png,image/jpeg" onFile={(file) => void flow.stageImage(file)} loading={flow.staging} disabled={flow.staging}>
                    {t('Choose Image', 'Choose image')}
                  </FilePicker>
                </div>
              </>
            )}
          </div>
        ) : null}

        {flow.choice === 'draw' ? (
          flow.staged?.style === 'drawn' ? (
            <div className="flex flex-col gap-2">
              <img src={flow.staged.previewUrl} alt="Your drawn signature" className="max-h-24 w-auto self-start object-contain" />
              <div>
                <Button variant="secondary" onClick={flow.clearStaged}>
                  {t('Draw Again', 'Draw again')}
                </Button>
              </div>
            </div>
          ) : (
            <SignaturePad
              Button={Button}
              classes={classes}
              busy={flow.staging}
              labels={{ clear: 'Clear', undo: 'Undo', use: t('Use This Signature', 'Use this signature') }}
              onUse={(dataUrl) => void flow.stageDrawing(dataUrl)}
            />
          )
        ) : null}

        {flow.stageError ? (
          <Alert tone="danger" role="alert">
            {flow.stageError}
          </Alert>
        ) : null}
      </div>
    </Card>
  )
}
