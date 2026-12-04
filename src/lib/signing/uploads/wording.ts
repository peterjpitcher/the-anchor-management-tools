/**
 * The words the owner and each signer agree to on an uploaded document. The exact text is stored
 * with the signature, and the server compares what it is sent with what this returns.
 */
export function uploadedOwnerAgreementText(title: string): string {
  return `I have read "${title}" and I agree to it. I understand that signing here has the same effect as signing it by hand.`
}

export const uploadedSignerAgreementText: typeof uploadedOwnerAgreementText = uploadedOwnerAgreementText
