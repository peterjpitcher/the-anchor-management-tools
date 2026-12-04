# Spec: Documents to sign (upload any PDF, place fields, sign, send)

Date: 4 December 2026. Status: spec only, no code, awaiting the owner's go-ahead.
Owner decisions in section 2 were given in chat on 4 December 2026.

## 1. What this is

A new section, "Documents to sign", where a super admin uploads any PDF (a client contract, a supplier agreement, anything not already covered by a built-in document), places fields on it, signs it first, and sends it to one or more people to complete and sign. Everyone gets the finished PDF by email with every signature and answer shown in place.

It is an extension of the shared signing feature (`src/lib/signing/`), not a second system. It reuses the emailed links, reminders, expiry, decline, the append-only evidence trail, the record page and the private `signed-documents` storage bucket. What is new is the uploaded PDF, the field layer, signature images, and the owner signing as a real step.

### What was researched

| Tool | Licence (checked on GitHub, 4 December 2026) | What we take from it |
|---|---|---|
| Documenso | AGPL-3.0 | The data shape: a field is a row with page, position, size, type and the one recipient it belongs to. Signing is parallel or sequential. |
| DocuSeal | AGPL-3.0 | The signer experience: a guided "next field" walk, one field at a time, with a progress count. |
| OpenSign | AGPL with extra terms | Nothing further. |

All three are AGPL, which the workspace rules gate. No code is copied and none is self-hosted. The build uses `pdf-lib` (MIT, already installed) to stamp the PDF, `@pdf-lib/fontkit` (MIT) to embed the handwriting font, and `pdf.js` (Apache-2.0) through `react-pdf` (MIT) to show pages on screen.

## 2. Owner decisions (4 December 2026)

1. Its own section. Any PDF, to anyone, with an optional link to an OJ Projects client.
2. Signature images are allowed in this section. The owner's own signature is an uploaded image he places on the page. A signer may upload an image of their signature or type their name and have it shown in a handwriting font. This changes the 12 October 2026 decision ("typed name plus tick, no drawn signature") for this document kind only; the fifteen existing kinds are untouched.
3. Usually one outside signer; several must be possible.
4. The signer always types their full name as well, whatever signature style they pick. Section 4 sets out what makes the signature stand up.
5. No deeds and nothing that needs a witness.
6. The brand is chosen per document: Orange Jelly (the default) or The Anchor. (First answered as Orange Jelly only; changed the same day because some contracts are for private events.)
7. Super admins only, for everything in this section.
8. The owner can add fields for information the contract is missing (company name, VAT number and so on). A required field must be completed before the signer can sign.
9. No saved layouts in the first version. Fields are placed fresh on each upload.

10. Signers can also draw their signature with a finger or mouse, as a third option beside typing and uploading.
11. Job title and the authority tick are asked only of someone signing for a company. Many signers will be private individuals (for example someone hiring for a private event), and they are asked for neither. The owner says which it is when adding each signer.
12. Email only. No text message code, in this version or planned.

Assumed, because the recommended option was not contradicted: the owner's signature is a real recorded step (time, device, address and approximate location captured like any signer's), and it happens before the document is sent.

## 3. The journey

### 3.1 The owner prepares the document (desktop)

Five steps on one guided screen, with a draft saved after each.

1. **Upload.** One PDF. Title (defaults to the file name), brand (Orange Jelly by default, or The Anchor), optional link to an OJ Projects client.
2. **Who signs.** The owner is always the first signer. Add one or more outside signers: full name, email, and whether they sign as a private individual (the default) or for a company, in which case the company name is entered. If a client is linked, the signer list offers that client's contacts (`invoice_vendor_contacts`) to pick from.
3. **Place fields.** The PDF is shown page by page. A side panel lists the field types; the owner picks who a field is for (each person has a colour), then clicks or drags it onto the page, moves it, resizes it and can delete it. Fields:

   | Field | Filled by | Behaviour |
   |---|---|---|
   | Signature | the person it is for | Image or handwriting-font name. Always required. |
   | Full name | the person it is for | Their typed full name, printed plainly. |
   | Date signed | nobody | Stamped automatically with the date they signed, London time. Cannot be typed. |
   | Text | the person it is for | A labelled box. Presets for the label: Company name, Company number, VAT number, Registered address, Job title; or any label the owner types. Required or optional. The owner can also assign a text field to himself and fill it before sending, to complete gaps in the contract. |
   | Tick box | the person it is for | Required (must be ticked) or optional. |

   The screen will not let the owner continue until every signer has at least one signature field. It warns, without blocking, if a signer has no date field.
4. **Sign your part.** The owner's own fields are highlighted one at a time. His saved signature image is dropped into each of his signature fields; if he has none saved, he is asked to upload one (kept for next time, replaceable in the section's settings). He fills any text fields assigned to himself, types his full name and ticks the agreement line.
5. **Review and send.** A preview of the PDF exactly as the signer will receive it, with the owner's signature already on it and the signer's empty fields outlined. An optional short personal message for the email. Then Send.

Until Send is pressed the draft can be edited or deleted freely. Any change to the file, the people or the fields after step 4 clears the owner's sign-off, and he signs again: his signature is only ever recorded against the exact PDF and fields that are sent. Once sent, the PDF, the people and the fields are frozen.

### 3.2 The signer completes and signs (phone or desktop, no login)

1. An email from the brand chosen for the document (Orange Jelly or The Anchor): who it is from, the document title, the personal message if any, and a button. The link is the existing kind: single purpose, stored only as a hash, valid 30 days.
2. The page shows the document inside the page, with the owner's signature already on it. A bar reads "3 things to complete" with a Next button that scrolls to each field in turn, as DocuSeal does.
3. Text fields and tick boxes are filled in place. Required ones are marked.
4. At a signature field the signer chooses how to sign:
   - **Type it.** Their name shown in a handwriting font.
   - **Upload an image.** A photo or scan of their signature (PNG or JPEG).
   - **Draw it.** With a finger on a phone or a mouse on a computer.
   One choice applies to all of their signature fields.
5. A final panel: type full legal name; if a company name was given, confirm job title and tick "I am authorised to sign this for [company]" (only when the owner marked them as signing for a company; a private individual sees neither); tick the agreement line; press Sign.
6. A confirmation page. They can also decline with a reason, as today.

The Sign button stays disabled until the document has been served to them, every required field is complete and every signature field is filled. The server checks all of this again and refuses otherwise.

### 3.3 After the last signature

1. The finished PDF is built: the PDF the signers saw, plus every signer's answers and signatures stamped where the fields were placed, plus the existing signing record page at the end.
2. Every outside signer is emailed the finished PDF as an attachment.
3. The owner is emailed the finished PDF as an attachment too. (Today the sender only gets a notice with no file; this kind changes that.)
4. The document shows as Completed in the section, with the finished PDF, the original upload and the full event trail.

If the finished PDF is too large to attach, the email carries a secure download link instead and says so. The cut-off is proposed as 10 MB; the plan sets it from the email provider's documented attachment limit.

### 3.4 Everything else that can happen to a document

| Event | What happens |
|---|---|
| Not signed after 3 and 7 days | Reminder email, existing job. A reminder issues a new link; the old one stops working (existing behaviour). |
| Not signed after 30 days | Expires. The owner is told. He can send it again as a new version. |
| A signer declines | Status Declined, the owner is emailed the reason. Other signers' links stop working. |
| The owner withdraws it | Void, with a reason. Links stop working. Signers who have not signed are not emailed; signers who already signed are told it was withdrawn. |
| The contract needs changing after sending | Void and send a new version. Nothing sent is ever edited. The new version supersedes the old one once signed (existing series and version rule). |
| The wrong email address was used | Void and resend. The email address is part of the evidence, so it is not editable on a sent document. |
| The request email cannot be delivered | Existing "Cannot email the signer" notice to the owner. |
| One of several signers has signed, the rest have not | Status Part signed. Reminders go only to those outstanding. |
| A draft is abandoned | It stays as a draft until the owner deletes it. Nothing is deleted automatically. |

## 4. What makes it legally sound

This is a summary of published guidance, not legal advice.

**The law.** In England and Wales an electronic signature is valid if the person intended it to authenticate the document (Law Commission, Electronic Execution of Documents, 2019, endorsed by the government in March 2020). The courts have accepted a typed name at the end of an email (Golden Ocean v Salgaocar, 2012) and even an automatically added email footer (Neocleous v Rees, 2019). No particular technology is required for an ordinary contract. The 2023 Industry Working Group report sets out best practice for evidence and security.

**So the question is never "is a typed or pasted signature allowed", it is "can we prove who did it and what they agreed to".** A signature image on its own proves little: anyone can paste one. The strength comes from the record around it. This build captures, for the owner and for every signer:

| Proof of | How |
|---|---|
| Who | The link was sent only to the email address the owner entered, and that address is recorded. The signer types their full legal name. |
| Intent | A separate tick on a plain statement: "I have read [title] and I agree to it. I understand that signing here has the same effect as signing it by hand." The exact wording agreed to is stored. |
| Authority (company signers only) | Job title, plus a tick that they are authorised to sign for the named company. Not asked of a private individual. |
| What they saw | A SHA-256 fingerprint of the exact PDF served to them, and proof it was served before they signed. |
| What they entered | Every field value with the time it was saved, the signature style chosen, and a fingerprint of any signature image. |
| When and where | Time, IP address, device and browser, approximate town and country. |
| That nothing changed afterwards | Fingerprints of the original upload, the owner-signed copy and the finished PDF. The event trail is append-only at the database. |
| The trail itself | A record page at the end of the finished PDF listing all of the above for every signer. |

**Limits to know about.**
- Not for deeds, wills, land registry documents or anything needing a witness. The upload screen says so.
- An emailed link proves control of the mailbox, not the person's identity. That is the usual standard for an ordinary commercial contract signed by email link. A code sent by text message would add a second proof; the owner has decided on email only.
- The owner signs before the client fills in the missing details (company number, VAT number). His signature therefore covers the contract as sent, and the client's entries are their own statements. If a detail the client adds changes what the owner is agreeing to, it belongs in the contract text before upload, not in a field.
- With several outside signers, each signs the owner-signed copy and does not see the others' entries until the finished PDF arrives. All of them receive the finished copy.
- For an unusually high-value contract, a solicitor's view on the agreement wording is worth having once.

## 5. Design

### 5.1 Fit with the signing feature

- One new kind, `uploaded_document`: mode `sign`, brand set per document, source `generator`, completion hook `recordOnly`. The existing `brand` column on `signing_documents` already holds the brand for each document, so no schema change is needed: `staff` is Orange Jelly and `guest` is The Anchor. The kind's own brand is only the default. The business does not auto-sign (`companySigns: false`); the owner is an ordinary party who signs on screen with method `sender`.
- The owner is the existing `company` party role. Each outside signer is given one of the existing roles `client`, `supplier` or `customer`, picked when they are added (default `client`); no new role is needed. Fields point at a specific party, never at a role, so two signers with the same role cannot fill each other's boxes.
- One new subject type, `signing_upload`. The subject is the document's series: the first draft's id, carried by every later version (`series_id`). "Send a new version" on a sent document creates a new draft in the same series; when it is sent, the existing version rule gives it the next version number and `supersedes_id`, and the old one is marked superseded once the new one is signed. A fresh upload made from New document is a new series and supersedes nothing. When a client is linked, the document also shows in that client's drawer in OJ Projects beside the existing Client agreement panel.
- The existing `/signatures` list shows these documents to super admins, like every other kind.
- All new code sits inside the folders the signing guard already allows, plus the new section's route folder, which is added to the guard's list.

### 5.2 Data (one migration for tables, one for the kind)

The guard requires the kind-adding migration to contain nothing but the check constraint change, so there are two files, both named `*_document_signing_*`.

**`signing_upload_drafts`**: the editable working copy before sending.
`id`, `series_id` (its own id for a first version), `title`, `brand` (staff or guest), `message`, `vendor_id` (optional, `invoice_vendors`), `original_pdf_path`, `original_sha256`, `page_count`, `pages` (width, height and rotation of each page), `recipients` (JSON: name, email, company, order), `fields` (JSON while in draft), `owner_signed_at`, `sent_document_id` (set once sent, after which the row is read-only), `created_by`, `created_at`, `updated_at`.

**`signing_fields`**: the frozen fields of a sent document.
`id`, `document_id`, `party_id`, `type` (signature, full_name, date_signed, text, checkbox), `label`, `required`, `page`, `x`, `y`, `width`, `height` (each a fraction of the page from its top-left corner, so they survive any zoom or screen size), `value`, `filled_at`. A trigger refuses any change to position, type, label or party after insert, and any change to `value` once the party has signed.

**`signing_parties`** gains: `signature_style` (image, typed or drawn), `signing_for_company`, `signature_image_path`, `signature_image_sha256`, `job_title`, `company_name`, `authority_confirmed`.

**`signing_user_signatures`**: one saved signature image per staff user (`user_id`, path, fingerprint, updated at). Only the user's own row is ever read.

**Checks widened**: `kind` adds `uploaded_document`; `subject_type` adds `signing_upload`; `event` adds `field_saved` and `signature_added`.

All new tables follow the existing signing tables: row security on, no policies, nothing granted to `anon` or `authenticated`, service role only. `signing_record_signature` is extended (restating `SECURITY DEFINER`, `search_path` and grants from the live definition) to refuse a signature while any required field of that party is empty, and to accept address and device for a `sender` signature.

**Storage** (existing private `signed-documents` bucket):
`signing_upload/{draft_id}/original.pdf`, then per sent document `document.pdf` (the owner-signed copy every signer is shown, the one fingerprinted as `source_sha256`), `signatures/{party_id}.png`, and `signed.pdf`.

**New personal data stored**: signature images (the owner's and signers'), job titles and company details typed by signers. Kept seven years with the rest of the signing record. This needs the owner's explicit approval as part of the build.

### 5.3 PDF handling

- **Upload checks**: PDF only (checked by content, not file name), 20 MB (the limit expenses uploads already use, and the server action limit in `next.config.mjs`) and 100 pages at most (proposed). The plan must prove a file near 20 MB uploads on the live platform before relying on it; if the platform's own request limit is lower, the upload goes straight to storage with a signed upload URL instead. Files are refused if password protected or unreadable, with a plain message for each. Existing fillable form fields are flattened so they cannot be edited later.
- **Showing pages**: `pdf.js` through `react-pdf`. The worker file is served from our own domain, because the content security policy allows only PayPal and Supabase as third parties. The PDF bytes come from our own route, never a storage URL.
- **Stamping**: `pdf-lib` draws each value at its field. The stored fractions are converted to PDF points with the origin flipped (PDF counts from the bottom-left) and each page's rotation and crop box applied. Text shrinks to fit its box and never overflows it. Signature images are scaled to fit inside the box, keeping their shape.
- **Signature images**: an upload is PNG or JPEG only, 2 MB at most; a drawn signature is captured in the browser and sent as a PNG, and is treated exactly like an upload from then on. Every upload is decoded and re-encoded as PNG on the server, which strips hidden data and rejects anything that is not really an image.
- **Handwriting font**: one openly licensed font (SIL Open Font Licence) bundled with the app and embedded into the PDF, so the on-screen preview and the stamped result match. It needs an `outputFileTracingIncludes` entry or the serverless bundle ships without it.
- **Order of builds**: original upload, then the owner-signed copy (built once, at Send), then the finished copy (built once, after the last signature, from the owner-signed copy). Each is stored once and never overwritten.

### 5.4 Screens and routes

- `/documents-to-sign`: list (Drafts, Out for signing, Completed, Declined or withdrawn), with New document.
- `/documents-to-sign/new` and `/documents-to-sign/[id]`: the five-step preparation screen, then the record view once sent (status, people, events, downloads, Withdraw, Send again).
- `/documents-to-sign/settings`: the owner's saved signature image.
- `/sign/<token>`: the existing public page gains a view for this kind with the in-page document and guided fields. It must work on a phone.
- Navigation: one entry, "Documents to sign", in the Finance group of `NAV_GROUPS` beside OJ Projects, with the existing `superAdminOnly: true` flag (as Insights and Maintenance use).
- Built from `@/ds` components and design tokens. The field placing screen is desktop only and says so on a small screen.

### 5.5 Permissions

Super admins only: every server action and route in the section checks it on the server; hiding the menu entry is not the control. The app already has server-side super admin checks (used by the maintenance, checklist review and recruitment actions) and a `superAdminOnly` navigation flag. A signing kind, though, must name a `sendPermission` and `viewPermission` as module and action, and `/signatures` filters on the latter. Proposed: add an optional `superAdminOnly` setting to the kind definition, honoured by the send path, the record view and the `/signatures` filter, so no new permission module or grant migration is needed. The plan confirms this against the live roles before any code is written; if a new module turns out to be cleaner, its grant migration is applied only after the code is live.

### 5.6 Emails

All through `sendEmail`, in the document's brand. An Orange Jelly document uses the existing staff brand (colours from `STAFF`, the Orange Jelly wordmark) and the Orange Jelly sender identity the plan confirms from `src/lib/email/invoice-sender.ts`. An Anchor document uses the existing guest brand (colours from `GUEST`, The Anchor mark) and the venue's sender, exactly as private booking contracts do today. The signing page and the record page at the end of the finished PDF follow the same brand. The brand never changes the uploaded contract itself, only what we wrap around it. Request, reminder, finished copy to each signer, finished copy to the owner, plus the existing declined, expired and cannot-deliver notices. Every template is rendered with fixture data in tests and fails on `undefined`, `Invalid Date` or an empty title. Email is the only channel: no SMS.

### 5.7 Keeping the rest in step

- `npm run mcp:manifest` and the classing of every new action; `docs/agent-mcp.md` if agents need a note.
- `src/types/database.generated.ts` regenerated with the migration.
- `tests/guards/signing.test.ts`: kind count 15 to 16, the new route folder added to the signing home list, and the guard taught to follow `subject_type` and `event` changes through later migrations as it already does for `kind`.
- Project `CLAUDE.md` signing rule: add that uploaded documents use this section, and that signature images exist for this kind only.
- `assert-anon-surface.ts` after the migration.
- `Anchor-Systems/Systems map.md`: no change expected (nothing here is shared with the website or till); confirm in the plan.

## 6. Tests that must exist

- A document walked end to end: upload, place, owner signs, send, signer completes, finished PDF. The finished PDF is opened and looked at, as the customer would see it (lesson of 13 October 2026).
- Stamping on a rotated page, a landscape page, a page with a crop box, and a non-A4 page: each value lands inside its box.
- The server refuses a signature when: a required field is empty, a signature field is unfilled, the document was never served, the link is expired, the document is voided, or the field belongs to another signer.
- A signer cannot read or write another signer's fields with their own link.
- Two outside signers: Part signed after the first, Completed after the second, both stamped in the right boxes.
- A failing storage write and a failing email each show the user an error and raise the existing alert; nothing reports success (public write paths fail closed).
- Upload refusals: not a PDF, too large, too many pages, password protected. Signature image refusals: wrong type, too large, not really an image.
- A non-super-admin is refused by every action and route.
- Sent fields and the owner-signed PDF cannot be changed (database trigger test in the Postgres harness).
- An Anchor document: the request email, signing page, finished-copy email and record page all carry The Anchor's name, colours and logo and nothing of Orange Jelly's; and the reverse for an Orange Jelly document.
- Both time zones (`npm test` and `npm run test:utc`): "Date signed" is the London date for a signature made just after midnight UTC in summer.

## 7. Releases

Each is deployable on its own.

| Release | Contents | Visible result |
|---|---|---|
| 1 | Both migrations, upload, storage, the section and its list, the preparation screen through step 3 (place fields), saved signature image. | The owner can upload, place fields and save drafts. Nothing can be sent yet. |
| 2 | Owner signing, owner-signed copy, Send, the signer's page, stamping, finished copies by email, reminders, expiry, decline, withdraw, send again. | The whole flow works. |
| 3 | The client link: contact picker and the panel in the OJ Projects client drawer. | Uploaded contracts show on the client. |

## 8. Left out of version one

Saved layouts and templates; outside signers signing one after another in a set order; Word or image uploads; a certificate-based digital seal on the PDF; initials on every page; bulk sending; deeds and witnessed documents.

## 9. One document, walked through

Checked against every section above.

1. The owner uploads "Retainer agreement.pdf" (4 pages). A draft row is created; the file is stored as `original.pdf` with its fingerprint (5.2, 5.3).
2. He links the client and picks the contact as the one outside signer (3.1 step 2).
3. He places his signature and date on page 4, the client's signature, full name and date beside them, and two required text fields on page 1: Company number and VAT number (3.1 step 3, decision 8). All held in the draft's `fields` JSON; still editable.
4. He signs his part with his saved image, types his name, ticks the agreement (3.1 step 4). Nothing is frozen yet.
5. He presses Send. In one operation: a `signing_documents` row (kind `uploaded_document`, subject the draft), two parties, seven `signing_fields` rows, his signature recorded with method `sender` and his device details, his fields stamped into `document.pdf`, its fingerprint stored as `source_sha256`, the draft marked sent and read-only, the client's link emailed (5.1, 5.2, 5.3). Had he changed a field after step 4, Send would have been refused until he signed again (3.1). If any part fails, the document is voided and he sees the error (existing withdraw-on-failure behaviour).
6. Day 3: no signature, a reminder with a new link (3.4).
7. The client opens the link on a phone. `document.pdf` is served, which records that it was viewed. The bar says "4 things to complete": company number, VAT number, signature, name. The date is not counted because it fills itself (3.2).
8. They fill both text fields, choose "Type it", type their legal name, confirm job title and authority (they were added as signing for a company), tick the agreement, press Sign. The server re-checks everything, records the signature and the evidence, and completes the document because nobody is left (3.2, 4).
9. `signed.pdf` is built from `document.pdf` plus the client's four values and the date, plus the record page; fingerprinted and stored (3.3, 5.3).
10. The client and the owner each get the finished PDF by email (3.3, 5.6). The document shows as Completed in the section, in `/signatures`, and on the client's drawer (5.1, release 3).
11. Six months later the fee changes. From the old document the owner presses Send a new version, uploads the revised contract into the same series and sends it; the old one is marked superseded when the new one is signed (5.1). The old signed PDF and its trail remain untouched for seven years (3.4, 5.2).

## 10. Sources

- Law Commission, Electronic Execution of Documents (2019): https://lawcom.gov.uk/document/electronic-execution-of-documents
- GOV.UK, government response and report: https://www.gov.uk/government/publications/electronic-execution-of-documents
- Industry Working Group on eSignatures, final report (February 2023): https://www.gov.uk/government/publications/industry-working-group-on-esignatures-final-report
- Neocleous v Rees [2019] EWHC 2462 (Ch): https://caselaw.nationalarchives.gov.uk/ewhc/ch/2019/2462
- Golden Ocean v Salgaocar, summary: https://cms.law/en/gbr/legal-updates/electronic-signatures-and-contracts
- Documenso: https://github.com/documenso/documenso
- DocuSeal: https://github.com/docusealco/docuseal
- OpenSign: https://github.com/OpenSignLabs/OpenSign
- pdf-lib: https://github.com/Hopding/pdf-lib
- pdf.js: https://github.com/mozilla/pdf.js
