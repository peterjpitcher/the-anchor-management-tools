'use client'

import { useState } from 'react'
import { Button, Dropdown, DropdownItem, Icon, LinkButton, toast } from '@/ds'
import { sendPortalInvite } from '@/app/actions/employeeInvite'
import { useDeleteEmployeeAction } from '@/components/features/employees/DeleteEmployeeButton'
import { useEmployeeStatusActions } from '@/components/features/employees/EmployeeStatusActions'
import {
  EmployeeActionButton,
  type EmployeeHeaderAction,
} from '@/components/features/employees/employee-header-action'

interface EmployeeHeaderActionsProps {
  employeeId: string
  /** The name the delete dialog asks about. */
  employeeName: string
  status: string
  employmentStartDate: string | null
  /** The recorded last working day, which gates Mark as Former. */
  employmentEndDate: string | null
  /** separation_shift_policy, so Cancel Separation says which shifts were released. */
  separationShiftPolicy?: string | null
  canEdit: boolean
  canDelete: boolean
  /** Whether they already have a staff portal login; without one, Send portal invite is offered. */
  hasLogin?: boolean
}

/**
 * Send portal invite, for a current employee with no login: the same action as the roster row's
 * button, with the same once-only rule (after a sent or may-have-gone answer it is not offered
 * again on this page, so nobody sends a second email).
 */
function usePortalInviteAction(employeeId: string): EmployeeHeaderAction | null {
  const [pending, setPending] = useState(false)
  const [done, setDone] = useState(false)
  if (done) return null
  return {
    key: 'portal-invite',
    label: 'Send portal invite',
    icon: <Icon name="mail" size={16} />,
    loading: pending,
    onSelect: async () => {
      if (pending) return
      setPending(true)
      try {
        const result = await sendPortalInvite(employeeId)
        if (result.type === 'success') { setDone(true); toast.success(result.message) }
        else if (result.type === 'warning') { setDone(true); toast.warning(result.message, { duration: 10000 }) }
        else toast.error(result.message)
      } catch {
        setDone(true)
        toast.warning('We could not tell whether the invite went. Check with them before sending it again.', { duration: 10000 })
      } finally {
        setPending(false)
      }
    },
  }
}

interface DocumentLink {
  key: string
  label: string
  href: string
}

/** More than this many header actions collapse the extras into the "More" menu. */
const MAX_HEADER_ACTIONS = 3

/**
 * Employee page header actions, one row at every width: the secondary actions, then Edit
 * (secondary), then Delete (danger). When there are more than three actions in all, the documents
 * and the status actions collapse into one labelled "More" menu (the DS Dropdown), so Edit and
 * Delete stay one tap away. The menu is portalled and anchored to its trigger, and moves and flips
 * to stay on screen, so the same menu works at every phone width.
 *
 * The status and delete actions open dialogs. A menu unmounts its items when it closes, which is
 * the same click that chose the item, so the dialogs live here, outside the menu, and the menu
 * items only open them.
 */
export function EmployeeHeaderActions({
  employeeId,
  employeeName,
  status,
  employmentStartDate,
  employmentEndDate,
  separationShiftPolicy = null,
  canEdit: canEditRecord,
  canDelete,
  hasLogin = true,
}: EmployeeHeaderActionsProps): React.JSX.Element {
  // A former employee's record is history and read-only (business rule): no Edit, and the only
  // status action is Rehire. Their documents can still be downloaded.
  const isFormer = status === 'Former'
  const canEdit = canEditRecord && !isFormer
  const portalInvite = usePortalInviteAction(employeeId)
  const statusActions = useEmployeeStatusActions({
    employeeId,
    status,
    // The underlying permission, not the read-only flag: a Former record offers only Rehire,
    // which a manager who can edit employees must still see.
    canEdit: canEditRecord,
    employmentStartDate,
    employmentEndDate,
    separationShiftPolicy,
  })
  const deleteAction = useDeleteEmployeeAction({ employeeId, employeeName })

  // Delete is for a record that never got going: an invite that was not taken up. Anyone who has
  // worked here has shifts, clock history and pay behind them, and leaves through the separation
  // flow instead (the server refuses the rest).
  const showDelete = canDelete && status === 'Onboarding'

  // An onboarding employee has no details to put in their starter pack or contract yet. Both PDFs
  // print personal details (address, date of birth, NI number, pay), so they need employees edit,
  // the same permission that shows those details on the record.
  const documents: DocumentLink[] = status === 'Onboarding' || !canEditRecord
    ? []
    : [
        { key: 'starter-pack', label: 'New Starter PDF', href: `/api/employees/${employeeId}/starter-pack` },
        // The blank agreement for printing; the signed copy is on the Signing tab.
        { key: 'contract', label: 'Download agreement (unsigned)', href: `/api/employees/${employeeId}/employment-contract` },
      ]

  const showPortalInvite =
    canEdit && !hasLogin && (status === 'Active' || status === 'Started Separation') && portalInvite !== null
  const secondaryActions: EmployeeHeaderAction[] = [
    ...(showPortalInvite && portalInvite ? [portalInvite] : []),
    ...statusActions.actions,
  ]

  const actionCount =
    documents.length + secondaryActions.length + (canEdit ? 1 : 0) + (showDelete ? 1 : 0)
  const useMenu = actionCount > MAX_HEADER_ACTIONS

  const editLink = canEdit ? (
    <LinkButton href={`/employees/${employeeId}/edit`} size="sm" variant="secondary">
      Edit
    </LinkButton>
  ) : null

  const menu = (
    <Dropdown
      width="auto"
      trigger={
        <Button type="button" size="sm" variant="secondary" iconRight={<Icon name="chevronDown" size={14} />}>
          More
        </Button>
      }
    >
      {documents.map((document) => (
        <DropdownItem
          key={document.key}
          icon={<Icon name="download" size={16} />}
          onClick={() => window.open(document.href, '_blank', 'noopener,noreferrer')}
        >
          {document.label}
        </DropdownItem>
      ))}
      {secondaryActions.map((action: EmployeeHeaderAction) => (
        <DropdownItem
          key={action.key}
          icon={action.icon}
          danger={action.tone === 'danger'}
          disabled={action.disabled || action.loading}
          onClick={action.onSelect}
        >
          {action.label}
        </DropdownItem>
      ))}
    </Dropdown>
  )

  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {useMenu ? (
          menu
        ) : (
          <>
            {documents.map((document) => (
              <LinkButton
                key={document.key}
                href={document.href}
                size="sm"
                variant="secondary"
                target="_blank"
                icon={<Icon name="download" size={16} />}
              >
                {document.label}
              </LinkButton>
            ))}
            {secondaryActions.map((action) => (
              <EmployeeActionButton key={action.key} action={action} />
            ))}
          </>
        )}
        {editLink}
        {showDelete && <EmployeeActionButton action={deleteAction.action} />}
      </div>

      {/* Rendered once, outside both the menu and the row, so a dialog opened from a menu item
          outlives the menu closing. DS Modals render on the body. */}
      {statusActions.dialogs}
      {showDelete && deleteAction.dialog}
    </>
  )
}
