'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Badge, Button, ConfirmDialog, LinkButton, toast } from '@/ds'
import { deleteUploadDraft } from '@/app/actions/signing-uploads'
import { formatUploadRowSubtitle } from '@/app/(authenticated)/documents-to-sign/_shared/list-ui'
import { UPLOADED_STATUS_LABEL, UPLOADED_STATUS_TONE } from '@/lib/signing/uploads/status'
import type { UploadListRow } from '@/lib/signing/uploads/types'

export interface UploadListProps {
  rows: UploadListRow[]
}

function badgeFor(row: UploadListRow): { tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'; label: string } {
  if (row.status === 'draft') return { tone: 'neutral', label: 'Draft' }
  return { tone: UPLOADED_STATUS_TONE[row.status], label: UPLOADED_STATUS_LABEL[row.status] }
}

/** The rows of one Documents to Sign tab. Drafts can be deleted; sent documents can only be opened. */
export function UploadList({ rows }: UploadListProps): React.JSX.Element {
  const router = useRouter()
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set())
  const [pendingDelete, setPendingDelete] = useState<UploadListRow | null>(null)

  async function confirmDelete(): Promise<void> {
    const row = pendingDelete
    if (!row) return
    const result = await deleteUploadDraft({ draftId: row.draftId })
    // The dialog shows a thrown message and stays open, so a failed delete is never silent.
    if (result.error) throw new Error(result.error)
    setRemoved((current) => new Set(current).add(row.draftId))
    toast.success('Draft deleted')
    router.refresh()
  }

  const visible = rows.filter((row) => !removed.has(row.draftId))

  return (
    <>
      <ul className="divide-y divide-border">
        {visible.map((row) => {
          const badge = badgeFor(row)
          return (
            <li key={row.draftId} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 break-words">
                <p className="font-medium text-text-strong">{row.title}</p>
                <p className="text-xs text-text-muted">{formatUploadRowSubtitle(row)}</p>
                {row.signerNames.length > 0 ? (
                  <p className="text-xs text-text-muted">
                    {row.signerNames.join(', ')}
                    {row.status !== 'draft' && row.signerCount > 0
                      ? `. ${row.signedCount} of ${row.signerCount} signed`
                      : ''}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={badge.tone}>{badge.label}</Badge>
                <LinkButton href={`/documents-to-sign/${row.draftId}`} size="sm" variant="secondary">
                  Open
                  <span className="sr-only">: {row.title}</span>
                </LinkButton>
                {row.status === 'draft' ? (
                  <Button size="sm" variant="ghost" onClick={() => setPendingDelete(row)}>
                    Delete
                    <span className="sr-only">: {row.title}</span>
                  </Button>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>

      <ConfirmDialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={confirmDelete}
        title="Delete Draft"
        message={pendingDelete ? `Delete the draft "${pendingDelete.title}"? The uploaded file and the fields you placed will be lost.` : ''}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
      />
    </>
  )
}
