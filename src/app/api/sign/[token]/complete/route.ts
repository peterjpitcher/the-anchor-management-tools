import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { MAX_FIELDS } from '@/lib/signing/uploads/limits'
import { openPublicSigningRequest, signingError, signingJson, signingServerError } from '@/lib/signing/public-request'
import { completeUploadedSigning } from '@/lib/signing/uploads/sign'
import { gateSignerRequest } from '@/lib/signing/uploads/signer-fields'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Completing the last signature builds the finished PDF and its record page, which starts a browser.
export const maxDuration = 120

type RouteContext = { params: Promise<{ token: string }> }

const BodySchema = z.object({
  typed_name: z.string().trim().min(1).max(120),
  agreed: z.literal(true),
  agreed_text: z.string().min(1).max(600),
  signature: z.object({ style: z.enum(['image', 'typed', 'drawn']) }).nullable().optional(),
  values: z.record(z.string(), z.string().max(2000)).optional(),
  job_title: z.string().max(200).nullable().optional(),
  company_name: z.string().max(300).nullable().optional(),
  authority_confirmed: z.boolean().optional(),
})

interface Refusal { message: string; status: number }

const REFUSALS: Record<string, Refusal> = {
  // Fixable by the signer
  name_not_acceptable: { message: 'Please type your full name.', status: 400 },
  missing_name_or_agreement: { message: 'Please type your full name and tick the box.', status: 400 },
  required_fields_missing: { message: 'Please fill in every box marked as required.', status: 422 },
  signature_style_missing: { message: 'Please add your signature.', status: 422 },
  signature_style_invalid: { message: 'Please choose how to add your signature.', status: 422 },
  signature_image_missing: { message: 'Your signature image was not received. Please add it again.', status: 422 },
  authority_not_confirmed: { message: 'Please confirm you are allowed to sign for the company.', status: 422 },
  job_title_missing: { message: 'Please enter your job title.', status: 422 },
  value_invalid: { message: 'One of your answers is not allowed. Please check them and try again.', status: 400 },
  value_too_long: { message: 'One of your answers is too long. Please shorten it and try again.', status: 400 },
  field_not_found: { message: 'One of those boxes is not part of your document. Please reload the page and try again.', status: 403 },
  not_writable: { message: 'One of those boxes is filled in for you when you sign. Please reload the page and try again.', status: 400 },
  // The page or the link is out of date
  agreement_text_changed: { message: 'This page is out of date. Please reload it and try again.', status: 409 },
  document_not_viewed: { message: 'Please open the document before you sign it.', status: 409 },
  identity_not_checked: { message: 'Please confirm your date of birth first.', status: 403 },
  already_signed: { message: 'You have already signed this document.', status: 409 },
  already_declined: { message: 'You have already declined this document.', status: 409 },
  document_not_open: { message: 'This document is no longer open for signing.', status: 409 },
  link_expired: { message: 'This link has expired. Please ask us to send a new one.', status: 410 },
  link_replaced: { message: 'We have sent you a newer link for this document. Please use the latest email from us.', status: 410 },
  document_expired: { message: 'This request has expired. Please ask us to send the document again.', status: 410 },
  document_voided: { message: 'This document has been withdrawn. There is nothing for you to sign.', status: 410 },
  document_declined: { message: 'This document was declined by another signer and is no longer open.', status: 410 },
  document_superseded: { message: 'This document has been replaced by a newer version.', status: 410 },
  not_found: { message: 'This link is not valid. Please use the link in your most recent email.', status: 404 },
  wrong_kind: { message: 'This link is not valid. Please use the link in your most recent email.', status: 404 },
}

/** Signs an uploaded document: the final values, the signature style and the typed name, in one request. */
export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const { token } = await context.params
  try {
    const opened = await openPublicSigningRequest(request, token, { scope: 'signing-complete', maxAttempts: 10 })
    if ('response' in opened) return opened.response
    const refused = gateSignerRequest(opened.request, { requireServed: true })
    if (refused) return refused

    const parsed = BodySchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success || Object.keys(parsed.data.values ?? {}).length > MAX_FIELDS) {
      return signingError('VALIDATION_ERROR', 'Please type your full name and tick the box.', 400)
    }
    const body = parsed.data

    const result = await completeUploadedSigning({
      context: opened.request.context,
      evidence: opened.request.evidence,
      body: {
        typedName: body.typed_name,
        agreedText: body.agreed_text,
        signature: body.signature ?? null,
        values: body.values ?? {},
        jobTitle: body.job_title ?? null,
        companyName: body.company_name ?? null,
        authorityConfirmed: body.authority_confirmed === true,
      },
    })
    if (!result.ok) {
      const refusal = REFUSALS[result.reason] ?? { message: 'This could not be signed. Please contact us.', status: 409 }
      return signingError('REFUSED', refusal.message, refusal.status, {
        reason: result.reason,
        ...(result.fieldIds ? { field_ids: result.fieldIds } : {}),
      })
    }
    return signingJson({ signed: true, completed: result.completed }, 201)
  } catch (error) {
    return signingServerError('complete', error)
  }
}
