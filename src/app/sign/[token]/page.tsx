import { headers } from 'next/headers'
import { GuestIntro, GuestShell } from '@/components/features/guest'
import { SigningGuestView } from '@/components/features/guest/signing/SigningGuestView'
import { SigningUploadedGuestView } from '@/components/features/guest/signing/SigningUploadedGuestView'
import { SigningStaffView } from '@/components/features/signing/SigningStaffView'
import { SigningUploadedStaffView } from '@/components/features/signing/SigningUploadedStaffView'
import { StandalonePageHeader, StandaloneShell } from '@/components/shells/StandaloneShell'
import { Alert } from '@/ds'
import { readSigningEvidence } from '@/lib/signing/evidence'
import {
  getSigningDocument,
  getSigningPartyByToken,
  listOtherDocumentsToSign,
  recordSigningOpened,
  resolveSigningPartyState,
  withdrawIfSubjectClosed,
} from '@/lib/signing/service'
import { messageForState } from '@/lib/signing/public-request'
import { readUploadedContext } from '@/lib/signing/uploads/context'
import { getDraft } from '@/lib/signing/uploads/drafts'
import { buildUploadedSigningModel } from '@/lib/signing/uploads/signer-model'
import { UPLOADED_DOCUMENT_KIND } from '@/lib/signing/uploads/types'
import { buildSigningViewModel } from '@/lib/signing/view-model'
import { isKnownBotUserAgent } from '@/lib/user-agent-parser'

// Static and non-personal on purpose, like every public token page: no token, name or document
// title may reach a browser title or history entry.
export const metadata = { title: 'Sign a document', robots: { index: false, follow: false } }

export const dynamic = 'force-dynamic'

type PageProps = { params: Promise<{ token: string }> }

/**
 * The page behind a signing link. Anyone holding the link can reach it, so it shows only what
 * that one signer needs: the document's title, who sent it, and the form. An unknown link and a
 * malformed one get the same neutral screen, with no hint as to which it was.
 */
export default async function SignPage({ params }: PageProps): Promise<React.JSX.Element> {
  const { token } = await params
  const found = await getSigningPartyByToken(token)

  if (!found) {
    // We cannot tell whose brand to show, so this uses the plain staff frame.
    return (
      <StandaloneShell label="Document signing">
        <StandalonePageHeader title="This link is not valid" />
        <Alert tone="warning">
          Please use the link in your most recent email. If it still does not work, reply to that email and we will
          send you a new one.
        </Alert>
      </StandaloneShell>
    )
  }

  // The booking may have been cancelled, or the quote settled by phone, since the link was sent.
  const context = await withdrawIfSubjectClosed(found)

  const requestHeaders = await headers()
  // Mail scanners and link previews follow links too. They are not the signer opening it.
  if (!isKnownBotUserAgent(requestHeaders.get('user-agent'))) {
    try {
      await recordSigningOpened(context, readSigningEvidence(requestHeaders))
    } catch {
      // Not being able to note the opening must not stop someone reading their document.
    }
  }

  // An uploaded document has its own page, with the PDF inside it. Any other state of its link
  // (signed, declined, withdrawn, expired) is answered by the screen below, as for every kind.
  const linkState = resolveSigningPartyState(context, 'link')
  if (context.document.kind === UPLOADED_DOCUMENT_KIND && linkState === 'ready') {
    // The page sizes come from the draft the document was sent from: the signer's endpoints
    // carry fields, not geometry.
    const upload = readUploadedContext(context.document.context)
    const draft = upload ? await getDraft(upload.draft_id) : null
    const uploadedModel = buildUploadedSigningModel({
      context,
      state: linkState,
      blockedMessage: messageForState(linkState),
      pages: draft?.ok ? draft.data.pages : [],
      token,
    })
    const first = uploadedModel.recipientName.split(/\s+/)[0]
    const uploadedLead = `Hi ${first}, ${uploadedModel.senderName} has sent you this to read and sign.`
    if (uploadedModel.brand === 'guest') {
      return (
        <GuestShell width="wide">
          <GuestIntro kicker="Document signing" title={uploadedModel.title} lead={uploadedLead} />
          <SigningUploadedGuestView model={uploadedModel} />
        </GuestShell>
      )
    }
    return (
      <StandaloneShell label="Document signing" width="wide">
        <StandalonePageHeader title={uploadedModel.title} subtitle={uploadedLead} />
        <SigningUploadedStaffView model={uploadedModel} />
      </StandaloneShell>
    )
  }

  const [document, alsoToSign] = await Promise.all([
    getSigningDocument(context.document.id),
    listOtherDocumentsToSign(context),
  ])
  const model = buildSigningViewModel({
    context,
    state: resolveSigningPartyState(context, 'link'),
    otherParties: document?.parties ?? [],
    alsoToSign,
    endpoints: {
      document: `/api/sign/${token}/document`,
      identity: `/api/sign/${token}/identity`,
      sign: `/api/sign/${token}/sign`,
      decline: `/api/sign/${token}/decline`,
    },
  })
  // "Has sent you this to sign" only while there is something to sign.
  const firstName = model.recipientName.split(/\s+/)[0]
  const lead =
    model.initialPhase === 'form' || model.initialPhase === 'identity'
      ? `Hi ${firstName}, ${model.senderName} has sent you this to ${model.mode === 'acknowledge' ? 'read and confirm' : 'read and sign'}.`
      : `Hi ${firstName}, this is from ${model.senderName}.`

  if (model.brand === 'guest') {
    return (
      <GuestShell>
        <GuestIntro kicker="Document signing" title={model.title} lead={lead} />
        <SigningGuestView model={model} />
      </GuestShell>
    )
  }

  return (
    <StandaloneShell label="Document signing">
      <StandalonePageHeader title={model.title} subtitle={lead} />
      <SigningStaffView model={model} />
    </StandaloneShell>
  )
}
