'use client'

import { useState } from 'react'
import { Alert, Badge, Button, Card, ConfirmDialog, Field, FileButton, FileUpload, Input, ProgressBar, Segmented, SubHeading } from '@/ds'
import { confirmDraftFileUpload, requestDraftFileUpload, updateDraftDetails } from '@/app/actions/signing-uploads'
import { createClient } from '@/lib/supabase/client'
import { MAX_PDF_BYTES, MAX_PDF_PAGES } from '@/lib/signing/uploads/limits'
import type { ActionResult, UploadDraft, UploadErrorCode } from '@/lib/signing/uploads/types'
import type { SigningBrand } from '@/lib/signing/types'
import { ClientPicker } from './ClientPicker'

const BUCKET = 'signed-documents'
const MAX_PDF_MB = Math.round(MAX_PDF_BYTES / (1024 * 1024))

export const BRAND_LABEL: Record<SigningBrand, string> = {
  staff: 'Orange Jelly',
  guest: 'The Anchor',
}

const BRAND_OPTIONS = [
  { id: 'staff', label: BRAND_LABEL.staff },
  { id: 'guest', label: BRAND_LABEL.guest },
]

/** Plain wording for each reason a PDF can be refused. */
export const UPLOAD_REFUSAL_MESSAGE: Partial<Record<UploadErrorCode, string>> = {
  not_pdf: 'This file is not a PDF. Choose a PDF and try again.',
  too_large: `This PDF is larger than ${MAX_PDF_MB} MB. Make it smaller and upload it again.`,
  too_many_pages: `This PDF has more than ${MAX_PDF_PAGES} pages. Split it and send the parts one at a time.`,
  password_protected: 'This PDF is password protected. Remove the password and upload it again.',
  unreadable: 'We could not read this PDF. Save a fresh copy as a PDF and upload that.',
  sent: 'This document has already been sent, so its file cannot be changed.',
}

const NOT_CHANGED = 'Your draft has not changed.'

type Stage = 'idle' | 'preparing' | 'sending' | 'checking'

const STAGE_PROGRESS: Record<Exclude<Stage, 'idle'>, { value: number; text: string }> = {
  preparing: { value: 10, text: 'Getting ready to upload...' },
  sending: { value: 45, text: 'Sending the file...' },
  checking: { value: 85, text: 'Checking the file...' },
}

function looksLikePdf(file: File): boolean {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')
}

function refusalMessage(result: ActionResult<unknown>, fallback: string): string {
  if (result.code && UPLOAD_REFUSAL_MESSAGE[result.code]) return UPLOAD_REFUSAL_MESSAGE[result.code] as string
  return result.error?.trim() ? result.error : fallback
}

interface UploadStepProps {
  draft: UploadDraft
  /** Fields placed so far. Replacing the file may drop some, so the owner is warned first. */
  fieldCount: number
  /** The file was replaced: the draft as the server now holds it, fields and people included. */
  onFileReplaced: (draft: UploadDraft) => void
  /** Only the title or brand changed. */
  onDetailsSaved: (draft: UploadDraft) => void
  /** Someone else changed the draft first. */
  onStale: () => void
  onContinue: () => void
}

/** Step 1: the title, who it is from and the PDF itself. */
export function UploadStep({ draft, fieldCount, onFileReplaced, onDetailsSaved, onStale, onContinue }: UploadStepProps): React.JSX.Element {
  const [title, setTitle] = useState(draft.title)
  const [brand, setBrand] = useState<SigningBrand>(draft.brand)
  const [stage, setStage] = useState<Stage>('idle')
  const [error, setError] = useState<string | null>(null)
  const [titleError, setTitleError] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  // The client picker saves on its own; Continue waits for it so both never use the same updatedAt.
  const [clientSaving, setClientSaving] = useState(false)
  const [pendingReplacement, setPendingReplacement] = useState<File | null>(null)

  const hasFile = Boolean(draft.originalPdfPath)
  const uploading = stage !== 'idle'

  async function startUpload(file: File): Promise<void> {
    setError(null)
    if (!looksLikePdf(file)) {
      setError(`${UPLOAD_REFUSAL_MESSAGE.not_pdf} ${NOT_CHANGED}`)
      return
    }
    if (file.size > MAX_PDF_BYTES) {
      setError(`${UPLOAD_REFUSAL_MESSAGE.too_large} ${NOT_CHANGED}`)
      return
    }
    if (file.size === 0) {
      setError(`${UPLOAD_REFUSAL_MESSAGE.unreadable} ${NOT_CHANGED}`)
      return
    }

    setStage('preparing')
    try {
      // 1. Ask for a place to put it.
      const requested = await requestDraftFileUpload({ draftId: draft.id, fileName: file.name, fileSize: file.size })
      if (requested.code === 'stale') {
        onStale()
        return
      }
      if (requested.error || !requested.data) {
        setError(`${refusalMessage(requested, 'We could not start the upload. Try again.')} ${NOT_CHANGED}`)
        return
      }

      // 2. Send the file straight to storage. It never goes through the server action: Vercel
      // refuses a request body over 4.5 MB.
      setStage('sending')
      const { uploadId, path, token } = requested.data
      const stored = await createClient()
        .storage.from(BUCKET)
        .uploadToSignedUrl(path, token, file, { upsert: false, contentType: 'application/pdf' })
      if (stored.error) {
        setError(`The file could not be sent to storage. Check your connection and try again. ${NOT_CHANGED}`)
        return
      }

      // 3. Have the server check it and read its pages.
      setStage('checking')
      const confirmed = await confirmDraftFileUpload({ draftId: draft.id, uploadId })
      if (confirmed.code === 'stale') {
        onStale()
        return
      }
      if (confirmed.error || !confirmed.data) {
        setError(`${refusalMessage(confirmed, 'We could not check this file. Try again.')} ${NOT_CHANGED}`)
        return
      }
      onFileReplaced(confirmed.data.draft)
    } catch {
      setError(`Something went wrong while uploading. Try again. ${NOT_CHANGED}`)
    } finally {
      setStage('idle')
    }
  }

  function chooseFile(files: File[], replacing: boolean): void {
    const file = files[0]
    if (!file) return
    // Replacing a file can drop fields on pages that no longer exist and clears his sign-off.
    if (replacing && (fieldCount > 0 || draft.ownerSignedAt)) {
      setPendingReplacement(file)
      return
    }
    void startUpload(file)
  }

  async function handleContinue(): Promise<void> {
    setError(null)
    const trimmed = title.trim()
    if (!trimmed) {
      setTitleError('Enter a title for this document.')
      return
    }
    setTitleError(undefined)
    if (trimmed === draft.title && brand === draft.brand) {
      onContinue()
      return
    }
    setSaving(true)
    try {
      const result = await updateDraftDetails({
        draftId: draft.id,
        expectedUpdatedAt: draft.updatedAt,
        title: trimmed,
        brand,
      })
      if (result.code === 'stale') {
        onStale()
        return
      }
      if (result.error || !result.data) {
        setError(result.error?.trim() ? result.error : 'The title could not be saved. Try again.')
        return
      }
      onDetailsSaved(result.data.draft)
      onContinue()
    } catch {
      setError('The title could not be saved. Try again.')
    } finally {
      setSaving(false)
    }
  }

  const progress = stage === 'idle' ? null : STAGE_PROGRESS[stage]

  return (
    <Card>
      <div className="flex flex-col gap-5">
        <div>
          <SubHeading as="h3" className="text-base">Step 1: Upload your PDF</SubHeading>
          <p className="mt-1 text-ui text-text-muted">
            Choose the document you want signed. You will say who signs it and where next.
          </p>
        </div>

        <Field label="Document title" required error={titleError}>
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={200}
            placeholder="For example, Services agreement"
            disabled={uploading || saving}
          />
        </Field>

        <div className="flex flex-col gap-1.5">
          <span id="upload-brand-label" className="text-xs font-medium uppercase tracking-wider text-text-muted">
            Who is it from?
          </span>
          <Segmented
            options={BRAND_OPTIONS}
            value={brand}
            onChange={(id) => setBrand(id === 'guest' ? 'guest' : 'staff')}
            aria-labelledby="upload-brand-label"
          />
          <p className="text-xs text-text-soft">
            This sets the name, colours and logo on the email and the signing page.
          </p>
        </div>

        <ClientPicker draft={draft} onSaved={onDetailsSaved} onStale={onStale} onSavingChange={setClientSaving} disabled={saving || uploading} />

        {error && (
          <Alert tone="danger" title="This file was not uploaded">
            {error}
          </Alert>
        )}

        {progress && (
          <div className="flex flex-col gap-2" aria-live="polite">
            <ProgressBar value={progress.value} label="Upload progress" />
            <p className="text-ui text-text-muted">{progress.text}</p>
          </div>
        )}

        {hasFile ? (
          <div className="flex flex-col gap-3 rounded-default border border-border bg-surface-2 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="success">PDF uploaded</Badge>
                <span className="text-ui text-text">
                  {draft.pageCount === 1 ? '1 page' : `${draft.pageCount ?? 0} pages`}
                </span>
              </div>
              <p className="text-xs text-text-soft">
                Wrong file? Replace it. Fields on pages that no longer exist are removed.
              </p>
            </div>
            <FileButton
              accept=".pdf,application/pdf"
              variant="secondary"
              disabled={uploading}
              onFiles={(files) => chooseFile(files, true)}
            >
              Replace PDF
            </FileButton>
          </div>
        ) : (
          <FileUpload
            accept=".pdf,application/pdf"
            hint={`PDF only, up to ${MAX_PDF_MB} MB and ${MAX_PDF_PAGES} pages`}
            disabled={uploading}
            onFiles={(files) => chooseFile(files, false)}
          />
        )}

        <div className="flex justify-end">
          <Button onClick={() => void handleContinue()} disabled={!hasFile || uploading || clientSaving} loading={saving}>
            Continue
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={pendingReplacement !== null}
        onClose={() => setPendingReplacement(null)}
        onConfirm={() => {
          const file = pendingReplacement
          setPendingReplacement(null)
          if (file) void startUpload(file)
        }}
        title="Replace the PDF"
        message="Fields on pages that no longer exist will be removed, and your sign-off, if you have given it, will be cleared. Replace the PDF?"
        confirmLabel="Replace"
        cancelLabel="Cancel"
        tone="primary"
      />
    </Card>
  )
}
