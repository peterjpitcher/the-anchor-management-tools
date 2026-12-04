import { Icon, type IconName } from '@/ds'
import { SIGNER_COLOUR_CLASSES } from '@/lib/signing/uploads/fields'
import type { DraftField } from '@/lib/signing/uploads/types'
import { cn } from '@/lib/utils'
import { fieldShortLabel, type SignerColour } from './canvas-math'

const FIELD_ICON: Record<DraftField['type'], IconName> = {
  signature: 'edit',
  full_name: 'user',
  date_signed: 'calendar',
  text: 'fileText',
  checkbox: 'check',
}

export interface FieldBoxProps {
  field: Pick<DraftField, 'type' | 'label' | 'required'>
  colour: SignerColour
  selected?: boolean
  className?: string
}

/**
 * The look of one field: a box in its signer's colour with the type icon, a short label and a
 * required marker. It has no behaviour, so the placement canvas and the signer's page can share it.
 * It fills whatever positioned box it is put in.
 */
export function FieldBox({ field, colour, selected = false, className }: FieldBoxProps): React.ReactElement {
  const classes = SIGNER_COLOUR_CLASSES[colour]
  return (
    <span
      data-colour={colour}
      className={cn(
        'flex h-full w-full items-center gap-1 overflow-hidden rounded-sm border-2 border-dashed px-1 text-xs font-medium',
        classes.box,
        selected && 'border-solid',
        className
      )}
    >
      <Icon name={FIELD_ICON[field.type]} size={12} className="shrink-0" />
      {field.type !== 'checkbox' ? <span className="truncate">{fieldShortLabel(field)}</span> : null}
      {field.required ? (
        <span aria-hidden="true" className="ml-auto shrink-0">
          *
        </span>
      ) : null}
    </span>
  )
}
