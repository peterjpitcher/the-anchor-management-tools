'use client'

import { Alert, Badge, Button, Card, CardBody, CardHeader, Empty, toast } from '@/ds'
import { exportCustomerConsentAudit } from '@/app/actions/customerSmsActions'
import { formatLabel, formatLondonDateTime } from '../_lib/format'
import type { ConsentAuditEntry } from '../_lib/types'

interface ConsentAuditCardProps {
  customerId: string
  entries: ConsentAuditEntry[]
  error: string | null
  canExport: boolean
}

export function ConsentAuditCard({ customerId, entries, error, canExport }: ConsentAuditCardProps): React.JSX.Element {
  async function handleExport() {
    const result = await exportCustomerConsentAudit(customerId)
    if ('error' in result) {
      toast.error(result.error || 'Failed to export customer consent audit')
      return
    }
    const blob = new Blob([result.data], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = result.fileName
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
  }

  return (
    <Card>
      <CardHeader
        title="Consent Audit"
        subtitle="Recent contact preference evidence for this customer"
        action={
          canExport ? (
            <Button size="sm" variant="secondary" onClick={handleExport}>
              Export CSV
            </Button>
          ) : undefined
        }
      />
      {error ? (
        <CardBody>
          <Alert tone="danger" size="sm">
            The consent audit could not be loaded: {error}
          </Alert>
        </CardBody>
      ) : entries.length === 0 ? (
        <CardBody>
          <Empty size="sm" title="No consent records yet" />
        </CardBody>
      ) : (
        <ul className="divide-y divide-border">
          {entries.map((row) => (
            <li key={row.id} className="px-pad-card py-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-text">
                  {formatLabel(row.channel)} {formatLabel(row.purpose)}
                </span>
                <Badge size="sm">{formatLabel(row.status)}</Badge>
              </div>
              <p className="mt-1 text-xs text-text-muted">
                {row.capturedAt ? formatLondonDateTime(row.capturedAt) : 'Unknown time'} by {formatLabel(row.source)}
              </p>
              <p className="mt-1 text-xs text-text-muted">
                {formatLabel(row.captureMethod)} - {row.consentTextVersion || 'no version'}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
