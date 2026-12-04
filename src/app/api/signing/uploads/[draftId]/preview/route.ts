import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logger } from '@/lib/logger'
import { reportCronFailure } from '@/lib/cron/alerting'
import { requireSigningUploadsAdmin } from '@/lib/signing/uploads/access'
import { getDraft } from '@/lib/signing/uploads/drafts'
import { fieldsFingerprint } from '@/lib/signing/uploads/owner-signoff'
import { buildOwnerPreview } from '@/lib/signing/uploads/owner-signed'
import { readOwnerSignatureImage } from '@/lib/signing/uploads/ownership'
import { isPathOwnedByDraft, readObject } from '@/lib/signing/uploads/storage'
import { pdfStreamResponse } from '@/lib/signing/uploads/stream'
import { OWNER_RECIPIENT_KEY } from '@/lib/signing/uploads/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ draftId: string }> }

/**
 * The owner-signed copy as the signer will receive it, built in memory and streamed (step 5).
 * Super admin only, checked here because /api is public at the middleware level. Refused with 409
 * when the owner has not signed off, or when what he signed is no longer the file and fields as
 * they stand. Nothing is stored. Never cached.
 */
export async function GET(_request: NextRequest, context: RouteContext): Promise<Response> {
  const { draftId } = await context.params
  if (!z.string().uuid().safeParse(draftId).success) return new NextResponse('Draft not found', { status: 404 })

  try {
    await requireSigningUploadsAdmin()
  } catch (error) {
    return error instanceof Error && error.message === 'Unauthorized'
      ? new NextResponse('Unauthorized', { status: 401 })
      : new NextResponse('Permission denied', { status: 403 })
  }

  try {
    const found = await getDraft(draftId)
    if (!found.ok) {
      return found.code === 'not_found'
        ? new NextResponse('Draft not found', { status: 404 })
        : new NextResponse('The preview could not be built. Please try again.', { status: 500 })
    }
    const draft = found.data
    const signoff = draft.ownerSignature
    if (draft.sentDocumentId) return new NextResponse('This document has already been sent', { status: 409 })
    if (!draft.ownerSignedAt || !signoff) return new NextResponse('Sign your part first', { status: 409 })
    if (!draft.originalPdfPath || !draft.originalSha256 || !isPathOwnedByDraft(draft.originalPdfPath, draftId)) {
      return new NextResponse('This draft has no file yet', { status: 404 })
    }
    if (signoff.originalSha256 !== draft.originalSha256 || signoff.fieldsSha256 !== fieldsFingerprint(draft.fields)) {
      return new NextResponse('The document changed after you signed. Sign it again.', { status: 409 })
    }

    const user = await requireSigningUploadsAdmin()
    let signatureImage: Buffer | null = null
    if (draft.fields.some((field) => field.recipientKey === OWNER_RECIPIENT_KEY && field.type === 'signature')) {
      if (!signoff.signatureImageSha256) return new NextResponse('Sign your part first', { status: 409 })
      const image = await readOwnerSignatureImage(user.userId, signoff.signatureImageSha256)
      if (!image.ok) {
        if (image.reason !== 'failed') return new NextResponse('Your saved signature changed. Sign it again.', { status: 409 })
        throw new Error('The saved signature could not be read')
      }
      signatureImage = image.png
    }

    const original = await readObject(draft.originalPdfPath, draft.originalSha256)
    if (!original.ok) {
      if (original.reason === 'missing') return new NextResponse('The file could not be found', { status: 404 })
      throw new Error(`The original could not be read (${original.reason})`)
    }

    const preview = await buildOwnerPreview({
      original: original.bytes,
      pages: draft.pages,
      fields: draft.fields,
      owner: { typedName: signoff.typedName },
      // The date Send would stamp today.
      signedAt: new Date(),
      signatureImage,
    })
    return pdfStreamResponse(preview, { fileName: `${draft.title} (preview).pdf`, disposition: 'inline' })
  } catch (error) {
    logger.error('Uploaded document preview failed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { draftId },
    })
    await reportCronFailure('signing upload preview route', error, { draftId }).catch(() => false)
    return new NextResponse('The preview could not be built. Please try again.', { status: 500 })
  }
}
