'use client'

import { Badge, Button, Card, CardHeader, Empty, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/ds'
import { messageDeliveryStatusLabel, messageDeliveryStatusTone } from '@/lib/messages/status-ui'
import { formatDateTime } from './recruitment-shared'

/** The Communications tab: recent messages and AI runs. Loaded only when the tab is opened. */
export default function RecruitmentCommunicationsTab({
  filteredCommunications,
  aiRuns,
  openCommunicationDetail,
}: {
  filteredCommunications: any[]
  aiRuns: any[]
  openCommunicationDetail: (communication: any) => void
}) {
  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
      <Card>
        <CardHeader title="Recent Communications" />
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Type</TableHead>
                <TableHead>Channel</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>Sent</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredCommunications.map((communication: any) => (
                <TableRow key={communication.id}>
                  <TableCell>
                    <Button type="button" variant="link" className="whitespace-normal text-left" onClick={() => openCommunicationDetail(communication)}>
                      {communication.type?.replaceAll('_', ' ')}
                    </Button>
                  </TableCell>
                  <TableCell>{communication.channel}</TableCell>
                  <TableCell>
                    <Badge tone={messageDeliveryStatusTone(communication.delivery_status)}>
                      {messageDeliveryStatusLabel(communication.delivery_status)}
                    </Badge>
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <p className="max-w-md truncate">{communication.subject || communication.final_body}</p>
                  </TableCell>
                  <TableCell>{formatDateTime(communication.sent_at || communication.created_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {filteredCommunications.length === 0 && (
            <Empty size="sm" title="No communications yet" />
          )}
      </Card>

      <Card>
        <CardHeader title="AI Runs" />
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Operation</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Cost</TableHead>
                <TableHead>When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {aiRuns.map((run: any) => (
                <TableRow key={run.id}>
                  <TableCell>{run.operation?.replaceAll('_', ' ')}</TableCell>
                  <TableCell>{run.status}</TableCell>
                  <TableCell>{run.model}</TableCell>
                  <TableCell>GBP {Number(run.cost ?? 0).toFixed(4)}</TableCell>
                  <TableCell>{formatDateTime(run.created_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {aiRuns.length === 0 && <Empty size="sm" title="No AI runs yet" />}
      </Card>
    </div>
  )
}
