'use client'

import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, CardBody, CardHeader, ConfirmDialog, FileButton, Spinner, toast } from '@/ds'
import {
  getMySavedSignature,
  removeMySignatureImage,
  saveMySignatureImage,
} from '@/app/actions/signing-upload-signature'
import { MAX_SIGNATURE_IMAGE_BYTES } from '@/lib/signing/uploads/limits'

const ACCEPTED_TYPES = ['image/png', 'image/jpeg']

interface SavedState {
  hasSignature: boolean
  previewUrl: string | null
}

/**
 * The owner's saved signature image, used when he signs his own part of a document. Replacing
 * it never touches the old image until the new one is stored, so a failed upload keeps what
 * he had.
 */
export function SavedSignatureSettings(): React.JSX.Element {
  const [saved, setSaved] = useState<SavedState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [confirmingRemove, setConfirmingRemove] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    setLoadError(null)
    try {
      const result = await getMySavedSignature()
      if (result.error || !result.data) {
        setLoadError(result.error ?? 'Your saved signature could not be loaded.')
        return
      }
      setSaved({ hasSignature: result.data.hasSignature, previewUrl: result.data.previewUrl })
    } catch {
      setLoadError('Your saved signature could not be loaded.')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function onFiles(files: File[]): Promise<void> {
    const file = files[0]
    if (!file) return
    setActionError(null)
    // Checked here first for a quick answer. The server checks the bytes again.
    if (!ACCEPTED_TYPES.includes(file.type)) {
      setActionError('Choose a PNG or JPEG image.')
      return
    }
    if (file.size > MAX_SIGNATURE_IMAGE_BYTES) {
      setActionError('That image is over 2 MB. Choose a smaller one.')
      return
    }

    setUploading(true)
    try {
      const body = new FormData()
      body.set('file', file)
      const result = await saveMySignatureImage(body)
      if (result.error || !result.data) {
        setActionError(result.error ?? 'The signature could not be saved. Your old one has not changed.')
        return
      }
      setSaved({ hasSignature: true, previewUrl: result.data.previewUrl })
      toast.success('Signature saved')
    } catch {
      setActionError('The signature could not be saved. Your old one has not changed.')
    } finally {
      setUploading(false)
    }
  }

  async function confirmRemove(): Promise<void> {
    const result = await removeMySignatureImage()
    if (result.error) throw new Error(result.error)
    setSaved({ hasSignature: false, previewUrl: null })
    setActionError(null)
    toast.success('Signature removed')
  }

  return (
    <Card>
      <CardHeader title="Saved Signature" />
      <CardBody>
        <div className="space-y-4">
          <p className="text-sm text-text-muted">
            Upload a PNG or JPEG of your signature, up to 2 MB. It goes on a document only when you choose it at the
            signing step.
          </p>

          {loadError ? (
            <Alert tone="danger" title="Could not load your signature">
              {loadError}
            </Alert>
          ) : null}
          {actionError ? <Alert tone="danger">{actionError}</Alert> : null}

          {saved === null && !loadError ? (
            <div className="flex items-center gap-2 text-sm text-text-muted">
              <Spinner size="sm" />
              <span>Loading</span>
            </div>
          ) : null}

          {saved?.hasSignature && saved.previewUrl ? (
            <div className="rounded-lg border border-border bg-surface p-4">
              <img src={saved.previewUrl} alt="Your saved signature" className="max-h-24 max-w-full" />
            </div>
          ) : null}
          {saved && !saved.hasSignature ? <p className="text-sm text-text">You have not saved a signature yet.</p> : null}

          <div className="flex flex-wrap gap-2">
            <FileButton
              accept="image/png,image/jpeg"
              onFiles={(files) => void onFiles(files)}
              loading={uploading}
              disabled={saved === null}
              variant="secondary"
            >
              {saved?.hasSignature ? 'Replace Signature' : 'Upload Signature'}
            </FileButton>
            {saved?.hasSignature ? (
              <Button variant="ghost" onClick={() => setConfirmingRemove(true)} disabled={uploading}>
                Remove
              </Button>
            ) : null}
          </div>
        </div>
      </CardBody>

      <ConfirmDialog
        open={confirmingRemove}
        onClose={() => setConfirmingRemove(false)}
        onConfirm={confirmRemove}
        title="Remove Signature"
        message="Remove your saved signature? Documents you have already signed keep the signature they were signed with."
        confirmLabel="Remove"
        cancelLabel="Cancel"
        tone="danger"
      />
    </Card>
  )
}
