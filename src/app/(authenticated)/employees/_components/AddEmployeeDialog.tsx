'use client'

import { Button, Icon, Modal, type IconName } from '@/ds'

interface AddEmployeeDialogProps {
  open: boolean
  onClose: () => void
  /** "Invite them to fill in their details": opens the invite form. */
  onInvite: () => void
  /** "Enter details myself": goes to the New Employee page. */
  onEnterDetails: () => void
}

function Choice({
  icon,
  title,
  description,
  onClick,
}: {
  icon: IconName
  title: string
  description: string
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="secondary"
      onClick={onClick}
      icon={<Icon name={icon} size={18} />}
      className="h-auto w-full justify-start whitespace-normal py-3 text-left"
    >
      <span className="flex flex-col gap-0.5">
        <span className="font-semibold text-text-strong">{title}</span>
        <span className="text-meta font-normal text-text-muted">{description}</span>
      </span>
    </Button>
  )
}

/**
 * The one way to add someone from the roster. It asks how: invite them by email to fill in their
 * own details (they start as Onboarding), or type the details in now (they start as Active).
 */
export function AddEmployeeDialog({ open, onClose, onInvite, onEnterDetails }: AddEmployeeDialogProps): React.JSX.Element {
  return (
    <Modal open={open} onClose={onClose} title="Add employee" description="How would you like to add them?" width="md">
      <div className="flex flex-col gap-3">
        <Choice
          icon="mail"
          title="Invite them to fill in their details"
          description="We email them a link to set up their login and complete their own profile. They show as Onboarding until they finish."
          onClick={onInvite}
        />
        <Choice
          icon="edit"
          title="Enter details myself"
          description="Type in their details, bank, health and right to work now. They are added as Active."
          onClick={onEnterDetails}
        />
      </div>
    </Modal>
  )
}
