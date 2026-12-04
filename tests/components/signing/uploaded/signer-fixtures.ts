import type { UploadedSigningModel } from '@/lib/signing/uploads/signer-model'
import type { SignerField } from '@/lib/signing/uploads/types'

export const AGREED = 'I have read "Retainer agreement" and I agree to it. I understand that signing here has the same effect as signing it by hand.'

export function signerModel(over: Partial<UploadedSigningModel> = {}): UploadedSigningModel {
  return {
    brand: 'staff',
    title: 'Retainer agreement',
    senderName: 'Orange Jelly Limited',
    message: null,
    recipientName: 'Sam Example',
    expiresOn: '10 January 2027',
    signingForCompany: false,
    companyName: null,
    jobTitle: null,
    pages: [
      { page: 1, cropBox: { x: 0, y: 0, width: 595, height: 842 }, rotation: 0, width: 595, height: 842 },
      { page: 2, cropBox: { x: 0, y: 0, width: 595, height: 842 }, rotation: 0, width: 595, height: 842 },
    ],
    agreedText: AGREED,
    phase: 'form',
    blockedMessage: null,
    endpoints: {
      document: '/api/sign/tok/document',
      fields: '/api/sign/tok/fields',
      signatureImage: '/api/sign/tok/signature-image',
      complete: '/api/sign/tok/complete',
      decline: '/api/sign/tok/decline',
    },
    ...over,
  }
}

export function signerField(id: string, over: Partial<SignerField> = {}): SignerField {
  return { id, type: 'text', label: id, required: true, page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.05, value: null, ...over }
}

/** Page 1: "Company number" (top) and "VAT number"; page 2: signature, name, date and an optional tick. */
export function standardFields(): SignerField[] {
  return [
    signerField('vat', { label: 'VAT number', y: 0.5 }),
    signerField('company', { label: 'Company number', y: 0.2 }),
    signerField('sig', { type: 'signature', label: null, page: 2, y: 0.2 }),
    signerField('name', { type: 'full_name', label: null, required: true, page: 2, y: 0.3 }),
    signerField('date', { type: 'date_signed', label: null, required: false, page: 2, y: 0.4 }),
    signerField('tick', { type: 'checkbox', label: 'Send me news', required: false, page: 2, y: 0.5 }),
  ]
}

export function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export const BYTES = new ArrayBuffer(8)
