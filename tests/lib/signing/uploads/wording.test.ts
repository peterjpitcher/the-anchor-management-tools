import { describe, expect, it } from 'vitest'
import { uploadedOwnerAgreementText, uploadedSignerAgreementText } from '@/lib/signing/uploads/wording'

describe('uploaded document wording', () => {
  it('names the document and says signing here is the same as by hand', () => {
    expect(uploadedOwnerAgreementText('Retainer agreement')).toBe(
      'I have read "Retainer agreement" and I agree to it. I understand that signing here has the same effect as signing it by hand.'
    )
    expect(uploadedSignerAgreementText('X')).toBe(uploadedOwnerAgreementText('X'))
  })
})
