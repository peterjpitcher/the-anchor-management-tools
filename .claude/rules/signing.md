---
paths:
  - "src/lib/signing/**"
  - "src/components/features/signing/**"
  - "src/app/actions/signing*.ts"
  - "src/app/api/sign/**"
  - "src/app/api/signing/**"
  - "tests/guards/signing.test.ts"
---

# Signing and agreements

- **Signatures and agreements go through the shared signing feature** (`src/lib/signing/`). Anything a person must sign, accept or acknowledge (staff, customer, client or supplier) is a kind in `src/lib/signing/kinds.ts`: it is sent with `createSigningRequest`, shown on the record with `SignaturePanel` (`src/components/features/signing/`), and signed at `/sign/<token>`, in the staff portal or in person on a venue device. Never build a one-off agree box, a hand-set "signed" flag or a new signed-at column. A new document type means a new kind in the registry, a completion hook, a template (or a generator) and its tests; `tests/guards/signing.test.ts` fails on a kind that is incomplete and on any signature field outside the feature. Signed copies and the evidence trail (`signing_events`, append-only) are never edited or deleted; a change means a new version, which replaces the old one once it is signed. New template wording ships switched off and cannot be sent until the owner has filled every `[[TO CONFIRM: ...]]` gap and switched it on in Settings, Signing templates. Exceptions: table booking deposits and event tickets (paying is the agreement) and anything that needs a witness. Owner decision, 12 October 2026. One further exception: a private booking contract the customer accepted on paper or in writing is recorded by staff through `recordContractAcceptedAnotherWay` (`src/app/actions/signing-bookings.ts`), with a note of where the evidence is kept, and in no other way (owner decision, 13 October 2026). **Documents the owner uploads himself** (a PDF to be signed by outside people) live in `/documents-to-sign`, a super admin only section (`src/lib/signing/uploads/`, kind `uploaded_document`, owner decision 4 December 2026). Signature images exist for this kind only: the owner's saved image and a signer's own upload or drawing, re-encoded with `sharp`, never stored as received. Uploads go from the browser straight to storage (Vercel stops a request body over 4.5 MB), so no action takes PDF bytes. The finished copy of a document too large to attach goes by a secure copy link whose token is signed with a key derived from `CRON_SECRET` (`src/lib/signing/uploads/copy-link.ts`), so rotating `CRON_SECRET` stops copy links already emailed.
- **The signing page never shows a contract's A4 HTML.** It links to the server-rendered PDF, because a fixed-height A4 sheet breaks under a browser's minimum font size. The same PDF is what gets fingerprinted, so what the signer reads and what is recorded are one file.
- **A signing reminder issues a new link.** Only a hash of each link is stored, so the old one cannot be re-sent; the earlier link stops working when a reminder goes out.
