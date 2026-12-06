import type { UploadFieldType } from './types'

/**
 * How each field type is named on screen, in one place so the placement canvas, the wizard and
 * the signer's page cannot word the same field two ways. Pure: safe in client and server code.
 */
export const FIELD_TYPE_LABEL: Record<UploadFieldType, string> = {
  signature: 'Signature',
  full_name: 'Full name',
  date_signed: 'Date signed',
  text: 'Text',
  checkbox: 'Tick box',
}
