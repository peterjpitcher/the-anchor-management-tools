import { NextRequest, NextResponse } from 'next/server'
import { openPublicSigningRequest, signingError, signingJson, signingServerError } from '@/lib/signing/public-request'
import { gateSignerRequest } from '@/lib/signing/uploads/signer-fields'
import { readSignatureImageUpload, stageSignerSignatureImage } from '@/lib/signing/uploads/sign'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ token: string }> }

const REFUSALS = {
  image_invalid: { message: 'That is not a PNG or JPEG image we can read. Please try a different file.', status: 400 },
  image_too_large: { message: 'That image is too large. Please use one under 2 MB.', status: 413 },
  wrong_kind: { message: 'This link is not valid. Please use the link in your most recent email.', status: 404 },
} as const

/**
 * Stages the signer's signature image (an upload, or a drawing as a PNG data URL). The size is
 * checked as the body is read, the image is re-encoded on our side and stored at the signer's own
 * path, and nothing is signed yet.
 */
export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const { token } = await context.params
  try {
    const opened = await openPublicSigningRequest(request, token, { scope: 'signing-image', maxAttempts: 10 })
    if ('response' in opened) return opened.response
    const refused = gateSignerRequest(opened.request)
    if (refused) return refused

    const upload = await readSignatureImageUpload(request)
    if (!upload.ok) {
      const refusal = REFUSALS[upload.reason]
      return signingError('VALIDATION_ERROR', refusal.message, refusal.status, { reason: upload.reason })
    }
    const staged = await stageSignerSignatureImage(opened.request.context, upload.bytes)
    if (!staged.ok) {
      const refusal = REFUSALS[staged.reason]
      return signingError('VALIDATION_ERROR', refusal.message, refusal.status, { reason: staged.reason })
    }
    return signingJson({ sha256: staged.sha256 })
  } catch (error) {
    return signingServerError('signature image', error)
  }
}
