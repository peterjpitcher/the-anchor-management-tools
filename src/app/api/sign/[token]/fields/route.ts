import { NextRequest, NextResponse } from 'next/server'
import { openPublicSigningRequest, signingJson, signingServerError } from '@/lib/signing/public-request'
import { gateSignerRequest, listSignerFields } from '@/lib/signing/uploads/signer-fields'
import { uploadedSignerAgreementText } from '@/lib/signing/uploads/wording'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ token: string }> }

/**
 * The signer's own boxes on an uploaded document, the words they will agree to and how they are
 * described. Only this link's person, on this link's document. Only once the document has been
 * served to them, the same rule that gates signing.
 */
export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const { token } = await context.params
  try {
    const opened = await openPublicSigningRequest(request, token, { scope: 'signing-fields-read', maxAttempts: 60 })
    if ('response' in opened) return opened.response
    const refused = gateSignerRequest(opened.request, { requireServed: true })
    if (refused) return refused
    const { context: signing } = opened.request

    const fields = await listSignerFields(signing)
    return signingJson({
      fields,
      agreedText: uploadedSignerAgreementText(signing.document.title),
      party: {
        name: signing.party.name,
        signingForCompany: signing.party.signing_for_company,
        companyName: signing.party.company_name,
        jobTitle: signing.party.job_title,
      },
    })
  } catch (error) {
    return signingServerError('fields', error)
  }
}
