'use client'

import { useEffect, useState } from 'react'
import { Alert, Badge, Card, Empty, LinkButton, Spinner } from '@/ds'
import { listUploadedDocumentsForClient } from '@/app/actions/signing-upload-client'
import { formatUploadRowSubtitle } from '@/app/(authenticated)/documents-to-sign/_shared/list-ui'
import { UPLOADED_STATUS_LABEL, UPLOADED_STATUS_TONE } from '@/lib/signing/uploads/status'
import type { UploadListRow } from '@/lib/signing/uploads/types'

export interface UploadedDocumentsPanelProps {
  vendorId: string
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'hidden' }
  | { kind: 'error' }
  | { kind: 'ready'; rows: UploadListRow[] }

function badgeFor(row: UploadListRow): { tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'; label: string } {
  if (row.status === 'draft') return { tone: 'neutral', label: 'Draft' }
  return { tone: UPLOADED_STATUS_TONE[row.status], label: UPLOADED_STATUS_LABEL[row.status] }
}

/**
 * A client's uploaded documents, on the client's page. Only a super admin sees it: for anyone
 * else the action answers `forbidden` and the panel draws nothing at all, so the page looks as it
 * did before this feature existed.
 */
export function UploadedDocumentsPanel({ vendorId }: UploadedDocumentsPanelProps): React.JSX.Element | null {
  const [state, setState] = useState<PanelState>({ kind: 'loading' })

  useEffect(() => {
    let cancelled = false
    setState({ kind: 'loading' })
    void listUploadedDocumentsForClient(vendorId)
      .then((result) => {
        if (cancelled) return
        if (result.code === 'forbidden') {
          setState({ kind: 'hidden' })
          return
        }
        if (result.error || !result.data) {
          setState({ kind: 'error' })
          return
        }
        setState({ kind: 'ready', rows: result.data })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [vendorId])

  if (state.kind === 'hidden') return null

  return (
    <Card title="Uploaded Documents" subtitle="PDFs sent for signing and linked to this client.">
      {state.kind === 'loading' ? (
        <div className="flex items-center gap-2 text-sm text-text-muted" role="status">
          <Spinner /> Loading documents
        </div>
      ) : state.kind === 'error' ? (
        <Alert tone="danger">The documents for this client could not be loaded. Close this page and open it again.</Alert>
      ) : state.rows.length === 0 ? (
        <Empty
          size="sm"
          variant="minimal"
          icon="document"
          title="No uploaded documents"
          description="Nothing has been linked to this client yet. Link a document to them when you prepare it."
        />
      ) : (
        <ul className="divide-y divide-border">
          {state.rows.map((row) => {
            const badge = badgeFor(row)
            return (
              <li key={row.draftId} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 break-words">
                  <p className="font-medium text-text-strong">{row.title}</p>
                  <p className="text-xs text-text-muted">{formatUploadRowSubtitle(row)}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                  <LinkButton href={`/documents-to-sign/${row.draftId}`} size="sm" variant="secondary">
                    Open
                    <span className="sr-only">: {row.title}</span>
                  </LinkButton>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
