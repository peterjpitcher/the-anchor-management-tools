import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logger } from '@/lib/logger'
import { reportCronFailure } from '@/lib/cron/alerting'
import { requireSigningUploadsAdmin } from '@/lib/signing/uploads/access'
import { getDraft } from '@/lib/signing/uploads/drafts'
import { isPathOwnedByDraft, readObject } from '@/lib/signing/uploads/storage'
import { pdfStreamResponse } from '@/lib/signing/uploads/stream'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ draftId: string }> }

/**
 * The draft's processed original, for the owner's own screens (the viewer and the placement
 * canvas). Super admin only, checked here because /api is public at the middleware level. The
 * bytes are checked against the fingerprint stored with the draft, so a file that was swapped or
 * damaged in storage is never shown as the owner's document. Streamed: a PDF can pass 4.5 MB.
 */
export async function GET(_request: NextRequest, context: RouteContext): Promise<Response> {
  const { draftId } = await context.params
  if (!z.string().uuid().safeParse(draftId).success) {
    return new NextResponse('Draft not found', { status: 404 })
  }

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
      // getDraft says "could not be found" in words only for a missing row; a failed read is a server fault.
      return found.message.includes('could not be found')
        ? new NextResponse('Draft not found', { status: 404 })
        : new NextResponse('The document could not be loaded. Please try again.', { status: 500 })
    }
    const draft = found.data
    if (!draft.originalPdfPath || !draft.originalSha256) {
      return new NextResponse('This draft has no file yet', { status: 404 })
    }
    // A path read from the database is only followed when it is inside this draft's own folder.
    if (!isPathOwnedByDraft(draft.originalPdfPath, draftId)) {
      throw new Error('The draft points at a file outside its own folder')
    }

    const object = await readObject(draft.originalPdfPath, draft.originalSha256)
    if (!object.ok) {
      if (object.reason === 'missing') return new NextResponse('The file could not be found', { status: 404 })
      const error = new Error(object.reason === 'mismatch' ? 'A stored file does not match its fingerprint' : 'A stored file could not be read')
      logger.error('Uploaded document file failed', { error, metadata: { draftId, reason: object.reason } })
      await reportCronFailure('signing upload file route', error, { draftId, reason: object.reason }).catch(() => false)
      return new NextResponse('The document could not be loaded. Please try again.', { status: 500 })
    }

    return pdfStreamResponse(object.bytes, { fileName: `${draft.title}.pdf`, disposition: 'inline' })
  } catch (error) {
    logger.error('Uploaded document file route failed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { draftId },
    })
    await reportCronFailure('signing upload file route', error, { draftId }).catch(() => false)
    return new NextResponse('The document could not be loaded. Please try again.', { status: 500 })
  }
}
