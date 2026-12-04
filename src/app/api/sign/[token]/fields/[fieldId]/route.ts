import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { openPublicSigningRequest, signingError, signingJson, signingServerError } from '@/lib/signing/public-request'
import { MAX_TEXT_VALUE_LENGTH } from '@/lib/signing/uploads/limits'
import { gateSignerRequest, saveSignerField } from '@/lib/signing/uploads/signer-fields'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ token: string; fieldId: string }> }

// A little over the real limit, so a too-long value gets its own plain message from the checks below.
const BodySchema = z.object({ value: z.string().max(MAX_TEXT_VALUE_LENGTH * 4) })

const REFUSALS = {
  field_not_found: { code: 'REFUSED', message: 'That box is not part of your document.', status: 403 },
  not_writable: { code: 'VALIDATION_ERROR', message: 'That box is filled in for you when you sign.', status: 400 },
  value_invalid: { code: 'VALIDATION_ERROR', message: 'That answer is not allowed in this box. Please check it and try again.', status: 400 },
  value_too_long: { code: 'VALIDATION_ERROR', message: `Please keep this answer under ${MAX_TEXT_VALUE_LENGTH} characters.`, status: 400 },
  closed: { code: 'REFUSED', message: 'This document is no longer open for changes.', status: 409 },
} as const

/** Saves one text box or tick box of the signer's own. Signature, name and date are never written here. */
export async function PUT(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  // When the request reached us: a box written after this moment is newer than this save.
  const receivedAt = new Date().toISOString()
  const { token, fieldId } = await context.params
  try {
    const opened = await openPublicSigningRequest(request, token, { scope: 'signing-field-save', maxAttempts: 240 })
    if ('response' in opened) return opened.response
    const refused = gateSignerRequest(opened.request)
    if (refused) return refused

    const parsed = BodySchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return signingError('VALIDATION_ERROR', 'That answer is not allowed in this box. Please check it and try again.', 400)
    }

    const result = await saveSignerField(opened.request.context, fieldId, parsed.data.value, opened.request.evidence, receivedAt)
    if (!result.ok) {
      const refusal = REFUSALS[result.reason]
      return signingError(refusal.code, refusal.message, refusal.status, { reason: result.reason })
    }
    return signingJson({ savedAt: result.savedAt })
  } catch (error) {
    return signingServerError('field save', error)
  }
}
