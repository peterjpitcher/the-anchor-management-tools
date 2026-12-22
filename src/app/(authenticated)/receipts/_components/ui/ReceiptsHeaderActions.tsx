'use client'

import { useState } from 'react'
import { Button, Drawer, Icon } from '@/ds'
import type { ReceiptBatch } from '@/types/database'
import { ReceiptUpload } from './ReceiptUpload'
import { AccountantPackDialog } from './AccountantPackDialog'
import { ReceiptMoreMenu } from './ReceiptReclassify'
import { usePermissions } from '@/contexts/PermissionContext'

interface ReceiptsHeaderActionsProps {
  canExport: boolean
  /** Only a super admin's pack is full (expenses, gaming machine duty, claim summary) and can be marked sent. */
  isSuperAdmin?: boolean
  lastImport?: ReceiptBatch | null
}

/**
 * The two header buttons of the Receipts page and the "More" menu. Statement upload opens in a
 * side drawer and the accountant pack in a dialog, so neither takes room on the page itself.
 * The page shows this component twice (desktop and phone header); each copy has its own state.
 */
export function ReceiptsHeaderActions({ canExport, isSuperAdmin = false, lastImport }: ReceiptsHeaderActionsProps): React.JSX.Element {
  const { hasPermission } = usePermissions()
  const canManage = hasPermission('receipts', 'manage')
  const [uploadOpen, setUploadOpen] = useState(false)
  const [packOpen, setPackOpen] = useState(false)

  return (
    <>
      {canManage && <ReceiptMoreMenu />}
      {canExport && (
        <Button variant="secondary" size="sm" icon={<Icon name="download" size={16} />} onClick={() => setPackOpen(true)}>
          Accountant pack
        </Button>
      )}
      <Button variant="primary" size="sm" icon={<Icon name="upload" size={16} />} onClick={() => setUploadOpen(true)}>
        Upload statements
      </Button>

      <Drawer
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="Statement upload"
        description="Import a CSV statement and auto-match recurring items"
        size="md"
      >
        <ReceiptUpload lastImport={lastImport} bare />
      </Drawer>

      {canExport && (
        <AccountantPackDialog
          open={packOpen}
          onClose={() => setPackOpen(false)}
          canExport={canExport}
          isSuperAdmin={isSuperAdmin}
        />
      )}
    </>
  )
}
