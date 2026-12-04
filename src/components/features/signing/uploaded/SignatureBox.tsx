'use client'

import { useEffect, useRef, useState } from 'react'
import { MAX_TEXT_VALUE_LENGTH } from '@/lib/signing/uploads/limits'
import type { SignerField } from '@/lib/signing/uploads/types'
import { cn } from '@/lib/utils'
import { AnchoredPopover } from './AnchoredPopover'
import { FittedImage, FittedText } from './FittedText'
import { SignaturePad } from './SignaturePad'
import type { UploadedSigningChrome } from './signing-chrome'
import { TypedSignaturePreview } from './TypedSignaturePreview'
import type { SignatureChoice, StagedSignature, UploadedSigningFlow as FlowState } from './useUploadedSigning'

/**
 * A signature box on the document. Pressing it (or Next reaching it) opens the chooser in a
 * popover beside the box: Type it, Upload an image or Draw it, and "Use this signature". The page
 * does not scroll away. Escape or pressing outside closes it and puts back whatever was chosen
 * before; applying keeps the choice and shows the signature in every signature box.
 */

export const SIGNATURE_NAME_INPUT_ID = 'uploaded-signature-name'
/** Wide enough for a drawing area of at least about 280 x 120 inside the panel's padding. */
const POPOVER_MIN_WIDTH = 320
const POPOVER_MAX_WIDTH = 420

interface Props {
  field: SignerField
  flow: FlowState
  chrome: UploadedSigningChrome
  id: string
  style: React.CSSProperties
  frame: string
  tone: string
  done: boolean
  touch: string
  textFraction: number
  textMax: number
  textLineHeight: number
}

export function SignatureBox({ field, flow, chrome, id, style, frame, tone, done, touch, textFraction, textMax, textLineHeight }: Props): React.JSX.Element {
  const { classes } = chrome
  const frameRef = useRef<HTMLDivElement>(null)
  const open = flow.signatureOpenId === field.id
  const snapshot = useRef<{ choice: SignatureChoice | null; staged: StagedSignature | null }>({ choice: null, staged: null })
  const refocus = useRef(false)
  const wasOpen = useRef(false)

  // What was chosen when the chooser opened, for Escape and pressing outside.
  useEffect(() => {
    if (open && !wasOpen.current) snapshot.current = { choice: flow.choice, staged: flow.staged }
    if (!open && wasOpen.current && refocus.current) {
      refocus.current = false
      window.setTimeout(() => frameRef.current?.focus({ preventScroll: true }), 0)
    }
    wasOpen.current = open
  }, [open])

  function apply(): void {
    refocus.current = true
    flow.closeSignature()
  }

  function cancel(returnFocus: boolean): void {
    refocus.current = returnFocus
    flow.restoreSignature(snapshot.current.choice, snapshot.current.staged)
    flow.closeSignature()
  }

  function activate(): void {
    flow.openSignature(field.id)
  }

  const showTyped = flow.choice === 'typed'
  return (
    <>
      <div
        ref={frameRef}
        id={id}
        role="button"
        aria-label={done ? 'Your signature, chosen. Press to change it' : 'Signature, required. Press to choose how to sign'}
        aria-expanded={open || undefined}
        tabIndex={0}
        style={style}
        className={cn(frame, done ? 'border-solid' : 'border-dashed', 'justify-center', touch, tone)}
        onClick={activate}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            activate()
          }
        }}
      >
        {showTyped && flow.typedName.trim() ? (
          <TypedSignaturePreview name={flow.typedName} fitToBox className={classes.ink} />
        ) : flow.staged && (flow.choice === 'upload' || flow.choice === 'draw') ? (
          <FittedImage src={flow.staged.previewUrl} alt="" />
        ) : (
          <FittedText text="Sign here *" align="center" heightFraction={textFraction} maxSize={textMax} minSize={0} lineHeight={textLineHeight} />
        )}
      </div>
      {open ? (
        <AnchoredPopover
          anchorRef={frameRef}
          label={chrome.titleCase ? 'Your Signature' : 'Your signature'}
          className={classes.popover}
          minWidth={POPOVER_MIN_WIDTH}
          maxWidth={POPOVER_MAX_WIDTH}
          trapFocus
          testId="signature-popover"
          onOutside={() => cancel(false)}
          onEscape={() => cancel(true)}
        >
          <SignatureChooser flow={flow} chrome={chrome} onApply={apply} />
        </AnchoredPopover>
      ) : null}
    </>
  )
}

function SignatureChooser({ flow, chrome, onApply }: { flow: FlowState; chrome: UploadedSigningChrome; onApply: () => void }): React.JSX.Element {
  const { Alert, Button, FieldInput, FilePicker, Note, classes } = chrome
  const t = (titleCase: string, sentenceCase: string): string => (chrome.titleCase ? titleCase : sentenceCase)
  const [tab, setTab] = useState<SignatureChoice>(flow.choice ?? 'typed')
  const nameReady = flow.typedName.trim().length >= 2
  const options: Array<{ value: SignatureChoice; label: string }> = [
    { value: 'typed', label: t('Type It', 'Type it') },
    { value: 'upload', label: t('Upload an Image', 'Upload an image') },
    { value: 'draw', label: t('Draw It', 'Draw it') },
  ]

  // Focus goes into the chooser: the name box when typing, otherwise the chosen way of signing.
  useEffect(() => {
    // After the page's own "bring the box into view" focus (Next does both in one step).
    const timer = window.setTimeout(() => {
      const target = document.getElementById(SIGNATURE_NAME_INPUT_ID) ?? document.querySelector<HTMLElement>('[data-testid="signature-popover"] button[aria-pressed="true"]')
      target?.focus({ preventScroll: true })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [])

  function choose(next: SignatureChoice): void {
    setTab(next)
    flow.setChoice(next)
  }

  function applyTyped(): void {
    if (!nameReady) return
    flow.setChoice('typed')
    onApply()
  }

  const renderUse = (enabled: boolean, onClick: () => void): React.JSX.Element => (
    <Button variant="primary" disabled={!enabled} onClick={onClick}>
      {t('Use This Signature', 'Use this signature')}
    </Button>
  )

  return (
    <div className="flex flex-col gap-3">
      <div role="group" aria-label="How to sign" className="flex flex-wrap gap-2">
        {options.map((option) => (
          <Button key={option.value} variant={tab === option.value ? 'primary' : 'secondary'} pressed={tab === option.value} onClick={() => choose(option.value)}>
            {option.label}
          </Button>
        ))}
      </div>

      {tab === 'typed' ? (
        <div className="flex flex-col gap-2">
          <FieldInput
            id={SIGNATURE_NAME_INPUT_ID}
            label="Your full legal name"
            placement="popover"
            value={flow.typedName}
            maxLength={MAX_TEXT_VALUE_LENGTH}
            onChange={flow.setTypedName}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                applyTyped()
              }
            }}
            className={classes.fieldInput}
          />
          <Note>Shown like this when you sign:</Note>
          <TypedSignaturePreview name={flow.typedName} placeholder="Your name" className={cn('block text-3xl', classes.ink)} />
          <div>{renderUse(nameReady, applyTyped)}</div>
        </div>
      ) : null}

      {tab === 'upload' ? (
        <div className="flex flex-col gap-2">
          {flow.staged?.style === 'image' ? (
            <>
              <img src={flow.staged.previewUrl} alt="The picture of your signature that you chose" className="max-h-24 w-auto self-start object-contain" />
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" onClick={flow.clearStaged}>
                  {t('Choose Another Image', 'Choose another image')}
                </Button>
                {renderUse(true, onApply)}
              </div>
            </>
          ) : (
            <>
              <Note>A PNG or JPEG picture of your signature, up to 2 MB.</Note>
              <div className="flex flex-wrap items-center gap-2">
                <FilePicker accept="image/png,image/jpeg" onFile={(file) => void flow.stageImage(file)} loading={flow.staging} disabled={flow.staging}>
                  {t('Choose Image', 'Choose image')}
                </FilePicker>
                {renderUse(false, onApply)}
              </div>
            </>
          )}
        </div>
      ) : null}

      {tab === 'draw' ? (
        flow.staged?.style === 'drawn' ? (
          <div className="flex flex-col gap-2">
            <img src={flow.staged.previewUrl} alt="Your drawn signature" className="max-h-24 w-auto self-start object-contain" />
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={flow.clearStaged}>
                {t('Draw Again', 'Draw again')}
              </Button>
              {renderUse(true, onApply)}
            </div>
          </div>
        ) : (
          <SignaturePad
            Button={Button}
            classes={classes}
            busy={flow.staging}
            labels={{ clear: 'Clear', undo: 'Undo', use: t('Use This Signature', 'Use this signature') }}
            onUse={(dataUrl) => {
              // Taking the drawing is applying it: the chooser closes once the server has it.
              void flow.stageDrawing(dataUrl).then((taken) => {
                if (taken) onApply()
              })
            }}
          />
        )
      ) : null}

      {flow.stageError ? (
        <Alert tone="danger" role="alert">
          {flow.stageError}
        </Alert>
      ) : null}
    </div>
  )
}
