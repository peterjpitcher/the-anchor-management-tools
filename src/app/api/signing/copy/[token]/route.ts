import { NextRequest, NextResponse } from 'next/server'
import { checkGuestTokenThrottle } from '@/lib/guest/token-throttle'
import { readSigningEvidence } from '@/lib/signing/evidence'
import { alertSigningFault, insertEvent, loadDocument, readFinalPdf } from '@/lib/signing/internal'
import { verifyCopyLink } from '@/lib/signing/uploads/copy-link'
import { pdfStreamResponse } from '@/lib/signing/uploads/stream'
import { UPLOADED_DOCUMENT_KIND } from '@/lib/signing/uploads/types'
import type { SigningPartyRow } from '@/lib/signing/types'
import { createAdminClient } from '@/lib/supabase/admin'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Reading and streaming a finished PDF of up to about 20 MB.
export const maxDuration = 60

type RouteContext = { params: Promise<{ token: string }> }

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }

/** The one answer for every refusal, so the page never says whether a link was ever real. */
function notValid(): NextResponse {
  return new NextResponse('This link is not valid or has expired.', {
    status: 404,
    headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' },
  })
}

function plain(message: string, status: number, extra: Record<string, string> = {}): NextResponse {
  return new NextResponse(message, { status, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8', ...extra } })
}

/**
 * The secure download link for a finished uploaded document that was too large to attach
 * (plan A.7). Public: the link itself is the credential, so this checks it, throttles, answers a
 * bad link exactly as it answers an expired one, and streams the PDF (a plain response is capped
 * at 4.5 MB). Only a person who signed, on a finished document, is served.
 */
export async function GET(request: NextRequest, context: RouteContext): Promise<Response> {
  const { token } = await context.params

  try {
    const throttle = await checkGuestTokenThrottle({
      request,
      rawToken: token,
      scope: 'signing-copy-link',
      maxAttempts: 20,
      windowMs: 15 * 60 * 1000,
    })
    if (!throttle.allowed) {
      return plain('Too many attempts. Please wait a few minutes and try again.', 429, {
        'Retry-After': String(throttle.retryAfterSeconds),
      })
    }

    const verified = verifyCopyLink(token)
    if (!verified) return notValid()

    const admin = createAdminClient()
    const { data: partyRow, error: partyError } = await admin
      .from('signing_parties')
      .select('*')
      .eq('id', verified.partyId)
      .maybeSingle()
    if (partyError) throw new Error(`Could not read the signer: ${partyError.message}`)
    const party = partyRow as SigningPartyRow | null
    if (!party || party.status !== 'signed') return notValid()

    const document = await loadDocument(admin, party.document_id)
    if (
      !document ||
      document.kind !== UPLOADED_DOCUMENT_KIND ||
      // A newer version being signed later does not take back a copy someone is owed.
      (document.status !== 'completed' && document.status !== 'superseded') ||
      !document.final_pdf_path
    ) {
      return notValid()
    }

    const bytes = await readFinalPdf(admin, document)

    try {
      await insertEvent(admin, {
        documentId: document.id,
        partyId: party.id,
        event: 'downloaded',
        evidence: readSigningEvidence(request.headers),
        meta: { signed: true, via: 'copy_link' },
      })
    } catch (eventError) {
      // They are entitled to the copy; a missing trail line is ours to fix, so it is raised.
      await alertSigningFault('a copy download was not recorded', eventError, { documentId: document.id, partyId: party.id })
    }

    return pdfStreamResponse(bytes, { fileName: `${document.title}.pdf`, disposition: 'attachment' })
  } catch (error) {
    await alertSigningFault('the copy link failed', error, {})
    return plain('The copy could not be prepared. Please try again in a moment, or contact us.', 500)
  }
}
