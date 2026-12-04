'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FIELD_TYPE_LABEL } from '@/lib/signing/uploads/field-labels'
import { MAX_SIGNATURE_IMAGE_BYTES, MAX_TEXT_VALUE_LENGTH } from '@/lib/signing/uploads/limits'
import type { UploadedSigningModel } from '@/lib/signing/uploads/signer-model'
import { UPLOAD_FIELD_TYPES, type SignatureStyle, type SignerField } from '@/lib/signing/uploads/types'
import { usePdfBytes, type PdfBytesState } from './usePdfBytes'

/**
 * Everything the signer's page does, apart from drawing it: loading the document once, loading
 * the person's own fields, saving each answer as it is given, counting what is left, walking
 * from one thing to the next, choosing and staging a signature, and the final signing.
 *
 * Rules it keeps (plan D.4 and G):
 * - The document is fetched once, and only after the page is on screen (usePdfBytes). The fields
 *   are asked for only after that, because the server refuses them until the document is served.
 * - A failed save never loses what was typed: the value stays on screen, a notice says so, and
 *   the final `complete` call carries every value anyway.
 * - Nothing shows "signed" unless the server said so. A network failure and a server refusal both
 *   leave the page as it was, with a plain message.
 */

export const SAVE_DELAY_MS = 700
export const GENERIC_FAILURE =
  'Sorry, that did not go through. Please check your connection and try again, or reply to the email we sent you and we will sort it out.'
export const NAME_INPUT_ID = 'uploaded-typed-name'
export const FINISH_PANEL_ID = 'uploaded-finish-panel'

/** The id of the box drawn on the document for one field. */
export function fieldElementId(fieldId: string): string {
  return `uploaded-field-${fieldId}`
}

export type SignatureChoice = 'typed' | 'upload' | 'draw'
export type UploadedSigningPhaseState = 'form' | 'signed' | 'declined'
export type SaveState = 'saving' | 'saved' | 'error'

/** An image the server has taken and holds for this person, waiting for the final signing. */
export interface StagedSignature {
  style: Extract<SignatureStyle, 'image' | 'drawn'>
  sha256: string
  /** A data URL to show it with. */
  previewUrl: string
}

export interface ProgressItem {
  key: string
  kind: 'field' | 'signature' | 'name'
  /** For a field: its id. */
  fieldId: string | null
  /** What to call it in the list of what is left. */
  label: string
  /** The id of the element Next scrolls to. */
  targetId: string
  done: boolean
}

export interface UploadedSigningFlow {
  phase: UploadedSigningPhaseState
  bytes: PdfBytesState
  fieldsState: 'loading' | 'ready' | 'error'
  loadError: string | null
  /** In page order: page, then top to bottom, then left to right. */
  fields: SignerField[]
  values: Record<string, string>
  saveStates: Record<string, SaveState>
  /** Names of the fields whose last save failed. */
  unsavedLabels: string[]
  setValue: (fieldId: string, value: string) => void
  toggleCheckbox: (fieldId: string) => void
  /** Save a field now (when the person leaves its box). */
  flushSave: (fieldId: string) => void
  editingId: string | null
  setEditingId: (fieldId: string | null) => void
  /** The person is done with a text box (Enter, Done, leaving it): save it now and close it, if it is still the one open. */
  finishEditing: (fieldId: string) => void
  /** Escape: put back what the box held when it was opened and close it, if it is still the one open. */
  cancelEditing: (fieldId: string, original: string) => void

  typedName: string
  setTypedName: (value: string) => void
  jobTitle: string
  setJobTitle: (value: string) => void
  authorityConfirmed: boolean
  setAuthorityConfirmed: (value: boolean) => void
  agreed: boolean
  setAgreed: (value: boolean) => void

  hasSignatureFields: boolean
  choice: SignatureChoice | null
  setChoice: (choice: SignatureChoice) => void
  staged: StagedSignature | null
  staging: boolean
  stageError: string | null
  /** Why a picture cannot be used (type, 2 MB), or null. Checked on the page; nothing is sent. */
  checkImageFile: (file: File) => string | null
  /** Send the picture and, only once the server has it, make it the signature. True when it did. */
  stageImage: (file: File) => Promise<boolean>
  /** Send the drawing and, only once the server has it, make it the signature. True when it did. */
  stageDrawing: (dataUrl: string) => Promise<boolean>
  clearStaged: () => void
  /** The typed, uploaded or drawn signature is ready to be sent. */
  signatureReady: boolean

  items: ProgressItem[]
  /** The number in "n things to complete". It never includes the date or a field that fills itself. */
  remaining: number
  currentKey: string | null
  /** Set by Next, a tap on a signature box or a refused signing: the page scrolls to `id`. `n` changes every time. */
  scrollTarget: { id: string; n: number } | null
  highlightIds: string[]
  next: () => void
  /** The signature box whose chooser is open beside it, or null. */
  signatureOpenId: string | null
  /** A press on a signature box (or Next reaching one): open the chooser beside that box. */
  openSignature: (fieldId: string) => void
  closeSignature: () => void

  /** Plain list of what still blocks Sign. */
  missing: string[]
  missingMessage: string
  canSign: boolean
  busy: boolean
  error: string | null
  completed: boolean
  submit: () => Promise<void>

  declining: boolean
  setDeclining: (value: boolean) => void
  declineReason: string
  setDeclineReason: (value: string) => void
  submitDecline: () => Promise<void>
}

type ApiResult = { ok: true; body: Record<string, unknown> } | { ok: false; message: string; fieldIds: string[] }

/** Calls one of our own endpoints and turns every outcome into a result: success only when the server said so. */
async function callApi(url: string, init: RequestInit): Promise<ApiResult> {
  try {
    const response = await fetch(url, { ...init, cache: 'no-store', credentials: 'same-origin' })
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (response.ok && payload && payload.success === true) return { ok: true, body: payload }
    const error = payload && typeof payload.error === 'object' && payload.error !== null ? (payload.error as Record<string, unknown>) : null
    const message = typeof error?.message === 'string' && error.message ? error.message : GENERIC_FAILURE
    const ids = Array.isArray(error?.field_ids) ? error.field_ids.filter((id): id is string => typeof id === 'string') : []
    return { ok: false, message, fieldIds: ids }
  } catch {
    return { ok: false, message: GENERIC_FAILURE, fieldIds: [] }
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }

export function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => resolve('')
    reader.readAsDataURL(file)
  })
}

/** What to call a field in plain words. */
export function fieldLabelOf(field: Pick<SignerField, 'type' | 'label'>): string {
  return field.label?.trim() || FIELD_TYPE_LABEL[field.type]
}

function sortFields(fields: SignerField[]): SignerField[] {
  return [...fields].sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x)
}

function isSignerField(value: unknown): value is SignerField {
  if (typeof value !== 'object' || value === null) return false
  const field = value as Record<string, unknown>
  return (
    typeof field.id === 'string' &&
    typeof field.type === 'string' &&
    (UPLOAD_FIELD_TYPES as readonly string[]).includes(field.type) &&
    typeof field.page === 'number' &&
    typeof field.x === 'number' &&
    typeof field.y === 'number' &&
    typeof field.width === 'number' &&
    typeof field.height === 'number'
  )
}

function styleFor(choice: SignatureChoice | null): SignatureStyle | null {
  if (choice === 'typed') return 'typed'
  if (choice === 'upload') return 'image'
  if (choice === 'draw') return 'drawn'
  return null
}

export function useUploadedSigning(model: UploadedSigningModel): UploadedSigningFlow {
  const bytes = usePdfBytes(model.endpoints.document)
  const [phase, setPhase] = useState<UploadedSigningPhaseState>('form')
  const [fieldsState, setFieldsState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [fields, setFields] = useState<SignerField[]>([])
  const [values, setValues] = useState<Record<string, string>>({})
  const valuesRef = useRef<Record<string, string>>({})
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [signatureOpenId, setSignatureOpenId] = useState<string | null>(null)

  const [typedName, setTypedName] = useState('')
  const [jobTitle, setJobTitle] = useState(model.jobTitle ?? '')
  const [authorityConfirmed, setAuthorityConfirmed] = useState(false)
  const [agreed, setAgreed] = useState(false)

  const [choice, setChoiceState] = useState<SignatureChoice | null>(null)
  const [staged, setStaged] = useState<StagedSignature | null>(null)
  const [staging, setStaging] = useState(false)
  const [stageError, setStageError] = useState<string | null>(null)

  const [currentKey, setCurrentKey] = useState<string | null>(null)
  const [scrollTarget, setScrollTarget] = useState<{ id: string; n: number } | null>(null)
  const scrollCount = useRef(0)
  const [highlightIds, setHighlightIds] = useState<string[]>([])

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [completed, setCompleted] = useState(false)
  const [declining, setDeclining] = useState(false)
  const [declineReason, setDeclineReason] = useState('')

  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const saveSequence = useRef(new Map<string, number>())
  // The save in flight for each box. A box has at most one: the next waits for it, so the server
  // sees one person's saves for a box in the order they were made.
  const inFlight = useRef(new Map<string, Promise<void>>())
  // Set from the moment Sign is pressed. No new save starts, and nothing is sent late.
  const completing = useRef(false)
  const fieldsUrl = model.endpoints.fields

  // The person's own fields, asked for only once the document has been served to them.
  useEffect(() => {
    if (!bytes.data) return
    const controller = new AbortController()
    setFieldsState('loading')
    void (async () => {
      const result = await callApi(fieldsUrl, { method: 'GET', signal: controller.signal })
      if (controller.signal.aborted) return
      const list = result.ok && Array.isArray(result.body.fields) ? result.body.fields.filter(isSignerField) : null
      if (!result.ok || !list) {
        setFieldsState('error')
        setLoadError(result.ok ? GENERIC_FAILURE : result.message)
        return
      }
      const sorted = sortFields(list)
      const initial: Record<string, string> = {}
      for (const field of sorted) {
        if (field.type === 'text') initial[field.id] = field.value ?? ''
        if (field.type === 'checkbox') initial[field.id] = field.value === 'true' ? 'true' : 'false'
      }
      valuesRef.current = initial
      setValues(initial)
      setFields(sorted)
      setLoadError(null)
      setFieldsState('ready')
    })()
    return () => controller.abort()
  }, [bytes.data, fieldsUrl])

  useEffect(() => {
    const pending = timers.current
    return () => {
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
    }
  }, [])

  const saveNow = useCallback(
    async (fieldId: string): Promise<void> => {
      if (completing.current) return
      const timer = timers.current.get(fieldId)
      if (timer) clearTimeout(timer)
      timers.current.delete(fieldId)
      const previous = inFlight.current.get(fieldId)
      const run = (async (): Promise<void> => {
        if (previous) await previous
        // Sign was pressed while this one waited its turn: the signature carries every value.
        if (completing.current) return
        const sequence = (saveSequence.current.get(fieldId) ?? 0) + 1
        saveSequence.current.set(fieldId, sequence)
        setSaveStates((state) => ({ ...state, [fieldId]: 'saving' }))
        const result = await callApi(`${fieldsUrl}/${encodeURIComponent(fieldId)}`, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify({ value: valuesRef.current[fieldId] ?? '' }),
        })
        // A newer save for the same box has started: its answer is the one that counts.
        if (saveSequence.current.get(fieldId) !== sequence) return
        setSaveStates((state) => ({ ...state, [fieldId]: result.ok ? 'saved' : 'error' }))
      })()
      inFlight.current.set(fieldId, run)
      try {
        await run
      } finally {
        if (inFlight.current.get(fieldId) === run) inFlight.current.delete(fieldId)
      }
    },
    [fieldsUrl]
  )

  const scheduleSave = useCallback(
    (fieldId: string, delay: number): void => {
      const existing = timers.current.get(fieldId)
      if (existing) clearTimeout(existing)
      if (delay <= 0) {
        void saveNow(fieldId)
        return
      }
      timers.current.set(
        fieldId,
        setTimeout(() => {
          void saveNow(fieldId)
        }, delay)
      )
    },
    [saveNow]
  )

  const setValue = useCallback(
    (fieldId: string, value: string): void => {
      valuesRef.current = { ...valuesRef.current, [fieldId]: value.slice(0, MAX_TEXT_VALUE_LENGTH) }
      setValues(valuesRef.current)
      setHighlightIds((previous) => (previous.includes(fieldId) ? previous.filter((id) => id !== fieldId) : previous))
      scheduleSave(fieldId, SAVE_DELAY_MS)
    },
    [scheduleSave]
  )

  const toggleCheckbox = useCallback(
    (fieldId: string): void => {
      const nextValue = valuesRef.current[fieldId] === 'true' ? 'false' : 'true'
      valuesRef.current = { ...valuesRef.current, [fieldId]: nextValue }
      setValues(valuesRef.current)
      setHighlightIds((previous) => (previous.includes(fieldId) ? previous.filter((id) => id !== fieldId) : previous))
      scheduleSave(fieldId, 0)
    },
    [scheduleSave]
  )

  const flushSave = useCallback(
    (fieldId: string): void => {
      if (timers.current.has(fieldId)) void saveNow(fieldId)
    },
    [saveNow]
  )

  const finishEditing = useCallback(
    (fieldId: string): void => {
      flushSave(fieldId)
      // Only if this box is still the open one: a click on Next may already have opened another.
      setEditingId((current) => (current === fieldId ? null : current))
    },
    [flushSave]
  )

  const cancelEditing = useCallback(
    (fieldId: string, original: string): void => {
      if ((valuesRef.current[fieldId] ?? '') !== original) {
        setValue(fieldId, original)
        flushSave(fieldId)
      }
      setEditingId((current) => (current === fieldId ? null : current))
    },
    [flushSave, setValue]
  )

  const signatureFields = useMemo(() => fields.filter((field) => field.type === 'signature'), [fields])
  const hasSignatureFields = signatureFields.length > 0
  const nameReady = typedName.trim().length >= 2

  const signatureReady = useMemo(() => {
    if (!hasSignatureFields) return true
    if (choice === 'typed') return nameReady
    if (choice === 'upload') return staged?.style === 'image'
    if (choice === 'draw') return staged?.style === 'drawn'
    return false
  }, [choice, hasSignatureFields, nameReady, staged])

  const signatureLabel =
    choice === 'upload'
      ? 'add your signature image'
      : choice === 'draw'
        ? 'draw your signature and confirm it'
        : 'choose how to sign'

  // The things the bar counts, in the order a person meets them. A typed signature is chosen
  // here and takes its words from the name box, which has its own place in the list.
  const items = useMemo<ProgressItem[]>(() => {
    const list: ProgressItem[] = []
    let signatureAdded = false
    for (const field of fields) {
      if (field.type === 'signature') {
        if (signatureAdded) continue
        signatureAdded = true
        list.push({
          key: 'signature',
          kind: 'signature',
          fieldId: field.id,
          label: signatureLabel,
          targetId: fieldElementId(field.id),
          done: choice === 'typed' || (choice === 'upload' && staged?.style === 'image') || (choice === 'draw' && staged?.style === 'drawn'),
        })
      } else if ((field.type === 'text' || field.type === 'checkbox') && field.required) {
        const label = fieldLabelOf(field)
        const done = field.type === 'text' ? (values[field.id] ?? '').trim().length > 0 : values[field.id] === 'true'
        list.push({
          key: `field:${field.id}`,
          kind: 'field',
          fieldId: field.id,
          label: field.type === 'text' ? `fill in "${label}"` : `tick "${label}"`,
          targetId: fieldElementId(field.id),
          done,
        })
      }
    }
    list.push({ key: 'name', kind: 'name', fieldId: null, label: 'type your full name', targetId: NAME_INPUT_ID, done: nameReady })
    return list
  }, [choice, fields, nameReady, signatureLabel, staged, values])

  const remaining = items.filter((item) => !item.done).length

  const missing = useMemo(() => {
    const list = items.filter((item) => !item.done).map((item) => item.label)
    if (model.signingForCompany) {
      if (jobTitle.trim().length === 0) list.push('type your job title')
      if (!authorityConfirmed) list.push('confirm you are authorised to sign')
    }
    if (!agreed) list.push('tick the box to agree')
    return list
  }, [agreed, authorityConfirmed, items, jobTitle, model.signingForCompany])

  const missingMessage =
    missing.length > 0 ? `Still to do: ${missing.join(', ')}.` : ''

  const ready = Boolean(bytes.data) && fieldsState === 'ready'
  const canSign = ready && missing.length === 0 && signatureReady && !busy

  const unsavedLabels = useMemo(
    () =>
      fields
        .filter((field) => saveStates[field.id] === 'error')
        .map((field) => fieldLabelOf(field)),
    [fields, saveStates]
  )

  const requestScroll = useCallback((id: string): void => {
    scrollCount.current += 1
    setScrollTarget({ id, n: scrollCount.current })
  }, [])

  const next = useCallback((): void => {
    const start = currentKey ? items.findIndex((item) => item.key === currentKey) : -1
    for (let step = 1; step <= items.length; step += 1) {
      const item = items[(start + step + items.length) % items.length]
      if (item && !item.done) {
        setCurrentKey(item.key)
        setEditingId(item.kind === 'field' && fields.find((field) => field.id === item.fieldId)?.type === 'text' ? item.fieldId : null)
        // A signature opens its chooser beside the box; the page only brings the box into view.
        setSignatureOpenId(item.kind === 'signature' ? item.fieldId : null)
        requestScroll(item.targetId)
        return
      }
    }
    // Everything is filled in: the only thing left is the last panel.
    setCurrentKey(null)
    setEditingId(null)
    setSignatureOpenId(null)
    requestScroll(FINISH_PANEL_ID)
  }, [currentKey, fields, items, requestScroll])

  const openSignature = useCallback((fieldId: string): void => {
    setStageError(null)
    setCurrentKey('signature')
    setEditingId(null)
    setSignatureOpenId(fieldId)
  }, [])

  const closeSignature = useCallback((): void => {
    setSignatureOpenId(null)
  }, [])

  const setChoice = useCallback(
    (next: SignatureChoice): void => {
      setChoiceState(next)
      setStageError(null)
      // An image held for another style is not this style's signature.
      setStaged((previous) => {
        const wanted = styleFor(next)
        return previous && previous.style === wanted ? previous : null
      })
    },
    []
  )

  const clearStaged = useCallback((): void => {
    setStaged(null)
    setStageError(null)
  }, [])

  const checkImageFile = useCallback((file: File): string | null => {
    if (file.type !== 'image/png' && file.type !== 'image/jpeg') return 'Please choose a PNG or JPEG picture of your signature.'
    if (file.size > MAX_SIGNATURE_IMAGE_BYTES) return 'That picture is over 2 MB. Please choose a smaller one.'
    return null
  }, [])

  // The server holds one image per signer and completion reads it, so nothing is sent until the
  // person applies it. A refusal leaves the earlier choice exactly as it was.
  const stageImage = useCallback(
    async (file: File): Promise<boolean> => {
      if (staging) return false
      setStageError(null)
      const problem = checkImageFile(file)
      if (problem) {
        setStageError(problem)
        return false
      }
      setStaging(true)
      const form = new FormData()
      form.append('file', file)
      const [result, preview] = await Promise.all([
        callApi(model.endpoints.signatureImage, { method: 'POST', body: form }),
        readAsDataUrl(file),
      ])
      setStaging(false)
      const sha256 = result.ok && typeof result.body.sha256 === 'string' ? result.body.sha256 : null
      if (!result.ok || !sha256) {
        setStageError(result.ok ? GENERIC_FAILURE : result.message)
        return false
      }
      setChoiceState('upload')
      setStaged({ style: 'image', sha256, previewUrl: preview })
      return true
    },
    [checkImageFile, model.endpoints.signatureImage, staging]
  )

  const stageDrawing = useCallback(
    async (dataUrl: string): Promise<boolean> => {
      if (staging) return false
      setStageError(null)
      setStaging(true)
      const result = await callApi(model.endpoints.signatureImage, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ dataUrl }),
      })
      setStaging(false)
      const sha256 = result.ok && typeof result.body.sha256 === 'string' ? result.body.sha256 : null
      if (!result.ok || !sha256) {
        setStageError(result.ok ? GENERIC_FAILURE : result.message)
        return false
      }
      setChoiceState('draw')
      setStaged({ style: 'drawn', sha256, previewUrl: dataUrl })
      return true
    },
    [model.endpoints.signatureImage, staging]
  )

  const submit = useCallback(async (): Promise<void> => {
    if (busy) return
    if (!ready) {
      setError('Please wait for the document to finish loading, then try again.')
      return
    }
    if (!canSign) {
      setError(missingMessage || 'Please complete everything above, then sign.')
      return
    }
    // Every value goes with the signature, so a save still on its way is not needed. Stop new
    // saves, drop the waiting ones and let every request already sent settle first: an older
    // answer landing after the final values would be the one the signature froze. (They are not
    // aborted: an aborted request may still be running on the server, and we would not know.)
    completing.current = true
    setBusy(true)
    for (const timer of timers.current.values()) clearTimeout(timer)
    timers.current.clear()
    await Promise.allSettled([...inFlight.current.values()])

    const sent: Record<string, string> = {}
    for (const field of fields) {
      if (field.type === 'text') sent[field.id] = (valuesRef.current[field.id] ?? '').trim()
      if (field.type === 'checkbox') sent[field.id] = valuesRef.current[field.id] === 'true' ? 'true' : 'false'
    }
    const style = hasSignatureFields ? styleFor(choice) : null

    setError(null)
    setHighlightIds([])
    const result = await callApi(model.endpoints.complete, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        typed_name: typedName.trim(),
        agreed: true,
        agreed_text: model.agreedText,
        signature: style ? { style } : null,
        values: sent,
        ...(model.signingForCompany
          ? { job_title: jobTitle.trim(), company_name: model.companyName, authority_confirmed: authorityConfirmed }
          : {}),
      }),
    })
    setBusy(false)
    // A refusal leaves the person on the form, so autosave works again.
    if (!result.ok) completing.current = false
    if (result.ok) {
      setCompleted(result.body.completed === true)
      setPhase('signed')
      return
    }
    setError(result.message)
    if (result.fieldIds.length > 0) {
      const firstId = fields.find((field) => result.fieldIds.includes(field.id))?.id ?? result.fieldIds[0]
      setHighlightIds(result.fieldIds)
      setCurrentKey(`field:${firstId}`)
      requestScroll(fieldElementId(firstId))
    }
  }, [
    authorityConfirmed,
    busy,
    canSign,
    choice,
    fields,
    hasSignatureFields,
    jobTitle,
    missingMessage,
    model.agreedText,
    model.companyName,
    model.endpoints.complete,
    model.signingForCompany,
    ready,
    requestScroll,
    typedName,
  ])

  const submitDecline = useCallback(async (): Promise<void> => {
    if (busy) return
    for (const timer of timers.current.values()) clearTimeout(timer)
    timers.current.clear()
    setBusy(true)
    setError(null)
    const result = await callApi(model.endpoints.decline, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reason: declineReason.trim() || null }),
    })
    setBusy(false)
    if (result.ok) setPhase('declined')
    else setError(result.message)
  }, [busy, declineReason, model.endpoints.decline])

  return {
    phase,
    bytes,
    fieldsState,
    loadError,
    fields,
    values,
    saveStates,
    unsavedLabels,
    setValue,
    toggleCheckbox,
    flushSave,
    editingId,
    setEditingId,
    finishEditing,
    cancelEditing,
    typedName,
    setTypedName,
    jobTitle,
    setJobTitle,
    authorityConfirmed,
    setAuthorityConfirmed,
    agreed,
    setAgreed,
    hasSignatureFields,
    choice,
    setChoice,
    staged,
    staging,
    stageError,
    checkImageFile,
    stageImage,
    stageDrawing,
    clearStaged,
    signatureReady,
    items,
    remaining,
    currentKey,
    scrollTarget,
    highlightIds,
    next,
    signatureOpenId,
    openSignature,
    closeSignature,
    missing,
    missingMessage,
    canSign,
    busy,
    error,
    completed,
    submit,
    declining,
    setDeclining,
    declineReason,
    setDeclineReason,
    submitDecline,
  }
}
