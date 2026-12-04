# Plan: Documents to sign (three releases)

Date: 4 December 2026. Status: plan only, no code. Source of truth for behaviour: `tasks/spec-2026-12-04-documents-to-sign.md`. Worktree: `/Users/peterpitcher/Cursor/OJ-AMS-documents-to-sign`, branch `feat/documents-to-sign`.

Where the work stands: local only. Two migrations are drafted in `supabase/migrations/` (`20261204112959_document_signing_uploaded_documents.sql`, `20261204113020_document_signing_uploaded_document_kind.sql`) and are not applied. No code is written.

## A. Decisions and findings

### A.1 Research results (checked 4 December 2026)

- [ ] (a) react-pdf and pdf.js. `react-pdf` latest is 11.1.0 and pins `pdfjs-dist` 6.5.438, which needs Node 22.13 or newer (npm registry). This repo is on Node 20 (`.nvmrc`, `engines >=20 <23`). Decision: **`react-pdf` 10.4.1 with `pdfjs-dist` 5.4.296**, both exact pins (5.4.296 needs Node `>=20.16`; React 19 is in 10.4.1's peer range). The repo already holds `pdfjs-dist` 5.6.205 through `officeparser`, so add `pdfjs-dist@5.4.296` as a direct dependency, run `npm ls pdfjs-dist`, and accept a nested copy under `officeparser` (its tests must still pass). react-pdf warns when the worker version differs from the library, so the worker is loaded with `new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url)` from the app's own copy, and a test asserts the installed version is `5.4.296`. Fallback if webpack fails to bundle the worker (react-pdf issue 1699): copy `pdf.worker.min.mjs` to `public/pdfjs/` and set `workerSrc` to that path. Both are same-origin, so the existing `worker-src 'self' blob:` covers them. Sources: https://github.com/wojtekmaj/react-pdf, https://registry.npmjs.org/react-pdf/latest. Rendering: every module that imports `react-pdf` is `'use client'` and loaded through `next/dynamic(..., { ssr: false })`. Eval and wasm: production CSP has no `'unsafe-eval'` (development adds it), and pdf.js 5.x still has the `isEvalSupported` and `useWasm` options (found in the installed 5.6.205 build), so pass `options = { isEvalSupported: false, useWasm: false, cMapUrl: '/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/pdfjs/standard_fonts/' }`, defined once outside the component. `cmaps` (1.6 MB) and `standard_fonts` (0.8 MB) are copied from `node_modules/pdfjs-dist` to `public/pdfjs/` and committed, with a test that they match the installed version. Proof still required: a real PDF under the production CSP, on a production build (`npm run build && npm start`, not `npm run dev`). That is a manual check in section F.
- [ ] (b) `@pdf-lib/fontkit` is 1.1.1, MIT, one dependency (`pako`), the fontkit `pdf-lib` documents for `pdfDoc.registerFontkit(fontkit)` (https://registry.npmjs.org/@pdf-lib/fontkit/latest, https://github.com/hopding/pdf-lib). It is not installed today. One report of "registerFontkit is not a function" under a bundler was fixed with `import * as fontkit` (https://github.com/cloudflare/workers-sdk/issues/8140), so the stamping tests run in `// @vitest-environment node`. `pdf-lib` is already in `serverExternalPackages`; add `@pdf-lib/fontkit` there too.
- [ ] (c) Handwriting font: **Allura Regular**, SIL OFL 1.1, no Reserved Font Name. Licence: https://github.com/google/fonts/blob/main/ofl/allura/OFL.txt. TTF: https://raw.githubusercontent.com/google/fonts/main/ofl/allura/Allura-Regular.ttf (static, 246,632 bytes, subsets latin, latin-ext, vietnamese; upstream https://github.com/googlefonts/allura). Copyright line: "Copyright 2010 The Allura Project Authors (https://github.com/googlefonts/allura)". Store the TTF and `OFL.txt` together at `public/fonts/signing/`. The same file is the on-screen `@font-face` and the file `pdf-lib` embeds, so preview and stamped result match. Coverage of `O'Brien`, a diaeresis name and a tilde name is inferred from the subsets, and a stamping test for each proves it in Release 2. The renderer replaces a curly apostrophe with a straight one before drawing. Alternative if Allura reads badly: Caveat (https://github.com/googlefonts/caveat), less like a signature.
- [ ] (d) Vercel limits (https://vercel.com/docs/functions/limitations, updated 24 August 2026): request body limit is **4.5 MB** by default; 20 MiB is a Public Beta needing Fluid compute, 4 GB function memory (Pro or Enterprise) and `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`. Next's `serverActions.bodySizeLimit: '20mb'` is only Next's own parser limit and cannot lift the platform limit. **The response body limit is also 4.5 MB, except for streamed responses.** Consequences: (1) a PDF up to 20 MB goes from the browser straight to Supabase Storage with `createSignedUploadUrl` and `uploadToSignedUrl`, the pattern already used by receipts (`src/app/(authenticated)/receipts/_components/ui/receiptUploadClient.ts`), maintenance photos and event images; (2) every route returning PDF bytes (the signer's `/api/sign/[token]/document`, the staff download, the placement file route) must return a **streamed** `Response`. Today the two existing routes return `new NextResponse(new Uint8Array(pdf))`, fine for ordinary contracts and a failure for a large one, so Release 1 adds a streaming helper for the new route and Release 2 stream 0 switches the two existing routes. The expenses action (`src/app/actions/expenses.ts`, 20 MB constant) posts files through a server action, so on Vercel it fails above 4.5 MB whatever the constant says; that is outside this change and is reported, not touched. Supabase Storage: Free plan caps files at 50 MB, Pro and Team raise the global limit in Storage settings, a per-bucket limit cannot exceed it, and a standard signed-URL upload is recommended up to about 6 MB, with resumable upload recommended above that for reliability (https://supabase.com/docs/guides/storage/uploads/standard-uploads, https://supabase.com/docs/guides/storage/uploads/file-limits). The `signed-documents` bucket has no size limit of its own (`20261013080854_document_signing_foundation.sql`), so the confirm step checks size and type itself. Do not set a 20 MB bucket limit: the finished PDF is the original plus stamps plus the record page and can pass 20 MB. To be checked on a preview: this project's Vercel plan and Storage global limit, by uploading a 19 MB PDF (section F).
- [ ] (e) Email limits. Resend: a message "can be no larger than 40MB (including attachments after Base64 encoding)" (https://resend.com/docs/dashboard/emails/attachments), so about 30 MB of PDF. Microsoft Graph: a file attachment under 3 MB goes inline; 3 to 150 MB needs an upload session on a draft (https://learn.microsoft.com/en-us/graph/outlook-large-attachments); Exchange Online's default message size is 35 MB (https://learn.microsoft.com/en-us/office365/servicedescriptions/exchange-online-service-description/exchange-online-limits). Our `sendEmail` Graph branch (`src/lib/email/emailService.ts`, around line 549) always puts attachments inline in one `sendMail` call and does not use upload sessions. Orange Jelly mail can be pinned to Graph by `invoiceEmailRouting()`. So the cut-off depends on the provider that will carry the message: **3 MB of PDF when Graph carries it, 10 MB when Resend carries it** (10 MB is the spec's figure and well inside Resend's limit). Anything larger is replaced by the secure download link (A.7). Release 2 stream 0 exports `resolveEmailProvider(pin?)` from `emailService.ts` so the copies code can ask which provider will be used. The recipient's own mail server limit is unknown and often 25 MB, another reason to stay low.

### A.2 Super admin

- [ ] Confirmed and improved. Server check: `PermissionService.isSuperAdmin(userId)` (`src/services/permission.ts`, cached 60 s, throws on a failed lookup, which callers treat as a refusal). This is what `requireMaintenanceSuperAdmin` in `src/app/actions/maintenance.ts` does; the maintenance photo actions use the `is_super_admin` RPC, the same predicate. Nav: `superAdminOnly: true` on the `NavItem`.
- [ ] The kind registry still requires `sendPermission` and `viewPermission`. Live roles were read on 4 December 2026 (read-only query on production): only `super_admin` holds `roles:manage`, and nobody holds `users:manage`. So set both permissions to `{ module: 'roles', action: 'manage' }` as a second lock, and add the real control: an optional `superAdminOnly?: boolean` on `SigningKindDefinition`, `true` for `uploaded_document`. The spec's proposal is confirmed with two additions: (1) the permission pair is a real second lock, not a placeholder, because a grant of `roles:manage` to another role later would otherwise open the section and an RBAC floor cannot express a ceiling; (2) the flag is honoured in the only three places that read the pair, `canSendSigningKind`, `canViewSigningKind` and `viewableSigningKinds` in `src/lib/signing/staff.ts` (grep confirms nothing else reads `sendPermission` or `viewPermission`). Honouring it in `viewableSigningKinds` keeps `/signatures`, `getSigningOverview` and `getSigningDocumentsForSubject` correct with no change to them.
- [ ] Every new action, page and route calls one helper, `requireSigningUploadsAdmin()` (A.8), and refuses with `Unauthorized` (no session) or `Insufficient permissions`. Pages use `redirect('/unauthorized')` as `maintenance/page.tsx` does. Public signer routes are authenticated by the link, not by this helper.

### A.3 Routes and nav

- [ ] Nav: one entry in the `Finance` group of `NAV_GROUPS` (`src/ds/shell/SidebarNav.tsx`), after `projects`: `{ id: 'documents-to-sign', label: 'Documents to Sign', icon: 'fileText', href: '/documents-to-sign', superAdminOnly: true }`. `tests/components/Sidebar.test.tsx` and `tests/components/nav-gating.test.ts` are checked for item counts.
- [ ] Staff pages (all under `src/app/(authenticated)/documents-to-sign/`): `/documents-to-sign` (list, tabs by `?show=` like `/signatures`), `/documents-to-sign/new` (creates a draft and redirects), `/documents-to-sign/[id]` (`id` is always a draft id: the wizard while unsent, the record view once `sent_document_id` is set), `/documents-to-sign/settings`, `/documents-to-sign/series/[seriesId]` (redirects to the latest draft in that series). Every folder has a `loading.tsx` rendering `<PageLoading />`.
- [ ] Why the series route exists: a document's subject is its series (`subject_id` is the first draft's id, kept by every later version), but the page needs a draft id. `describeSigningSubject` and `describeSigningSubjects` only receive the subject, so for `signing_upload` they return the title of the latest draft and the path `/documents-to-sign/series/{subject_id}`. Without it a version 2 record would link to the version 1 page.
- [ ] Staff API routes (under `/api/signing/`, already in the guard's home list): `GET /api/signing/uploads/[draftId]/file` (processed original, streamed), `GET /api/signing/uploads/[draftId]/preview` (Release 2: owner-signed copy built in memory), `GET /api/signing/copy/[token]` (Release 2: secure download link, A.7). The existing `GET /api/signing/documents/[id]/pdf` is reused for the sent document and its signed copy.
- [ ] Public signer routes (under `/api/sign/[token]/`): existing `document`, `decline`, `identity`, `sign` keep their behaviour; new `fields` (GET), `fields/[fieldId]` (PUT), `signature-image` (POST), `complete` (POST). The existing `sign` route stays for the fifteen existing kinds and refuses `uploaded_document` (test).
- [ ] `/sign` is already in `PUBLIC_PATH_PREFIXES`. No middleware change.

### A.4 Guard changes (`tests/guards/signing.test.ts`)

- [ ] `SIGNING_HOME` gains `'src/app/(authenticated)/documents-to-sign/'`. `ONE_OFF_PATTERN` matches `signed_at` inside `owner_signed_at`, `signature_image` inside `signature_image_path` and `typedName`, so anything naming those must sit in the home list. Libs, components and actions are already in it (`src/lib/signing/`, `src/components/features/signing/`, `src/app/actions/signing*`). Name every new action file `src/app/actions/signing-*.ts`. The OJ Projects panel lives in `src/components/features/signing/uploaded/`, not in the OJ Projects folder.
- [ ] The migration scan skips names containing `document_signing`: both new migrations do. Keep that in the names.
- [ ] `KIND_ADDITIONS` gains `kindAddition('20261204113020_document_signing_uploaded_document_kind.sql', false)`. The guard's `kindCheckHistory` only follows `*_kind_check`. Generalise it to a helper `checkHistory(table, column)` that follows `ALTER TABLE public.<table> DROP CONSTRAINT IF EXISTS <table>_<column>_check, ADD CONSTRAINT ...` for `signing_documents.kind`, `signing_documents.subject_type` and `signing_events.event` (the new migration replaces all three in separate statements, each only adding values at the end). The `subject_type` and `event` tests compare `checkHistory(...).at(-1)` with `SIGNING_SUBJECT_TYPES` and `SIGNING_EVENTS`, not the foundation alone (that would fail on `signing_upload`, `field_saved`, `signature_added`).
- [ ] The kind count test goes from fifteen to sixteen (`SIGNING_KINDS`, the live check); template kinds stay nine. The generator-kind test needs `uploaded_document` to be `source: 'generator'` (it is).
- [ ] The test `adds a kind without opening anything` keeps passing only while the kind migration holds no table, grant, function, policy, UPDATE or DELETE. It does not.
- [ ] `keeps every signing table closed to anon and authenticated` reads the foundation only. Add a second block reading `20261204112959_document_signing_uploaded_documents.sql` that asserts, for `signing_fields`, `signing_upload_drafts`, `signing_user_signatures`: `ENABLE ROW LEVEL SECURITY`, `REVOKE ALL ... FROM PUBLIC, anon, authenticated`, no `GRANT ... TO anon|authenticated|PUBLIC`, no `CREATE POLICY`, no `SECURITY DEFINER`.
- [ ] New guard `tests/guards/signing-uploads.test.ts`: (1) every `'use client'` file under `src/components/features/signing/uploaded/`, `src/components/features/guest/signing/` and `src/app/(authenticated)/documents-to-sign/` imports nothing from the server-only list (`@/lib/signing/service`, `@/lib/signing/uploads/{pdf-inspect,pdf-stamp,images,storage,access,drafts,send,sign,final-build,copies,emails,certificate,copy-link,stream}`, `@/lib/supabase/admin`, `sharp`, `pdf-lib`); type-only imports are allowed; (2) no file outside `src/lib/signing/uploads/` and `src/app/actions/signing-upload*.ts` imports `pdf-lib`.

### A.5 Where new logic lives

New logic goes in new files under `src/lib/signing/uploads/`. Existing files get only thin seams with fixed signatures (listed in each release's stream 0), so parallel streams never edit `service.ts`.

### A.6 `next.config.mjs`

- [ ] `outputFileTracingIncludes['/**']` gains `./public/fonts/signing/Allura-Regular.ttf` (Release 2 stream 0). Finishing runs from three places (the signer's `complete` route, the staff download route and the cron `/api/cron/signing-reminders`), and Send runs in a server action, and the font helper reads the file with `fs` exactly as the logo helpers do (`tests/guards/document-logo-tracing.test.ts`). Add `tests/guards/signing-font-tracing.test.ts` asserting the entry exists and every `fs` read of `public/fonts/signing/` in `src/lib/signing/uploads/` names a traced file.
- [ ] `serverExternalPackages` gains `'@pdf-lib/fontkit'` (Release 1 stream 0). `sharp` 0.34.5 is already installed.
- [ ] `serverActions.bodySizeLimit` stays `'20mb'`. No new action receives a PDF. The only files through actions or routes are signature images (2 MB cap).
- [ ] CSP: no change. `worker-src 'self' blob:`, `img-src 'self' data: blob: https:`, `font-src 'self' data:` and `connect-src 'self' https://*.supabase.co` already cover the same-origin worker, canvas images, the self-hosted font and the direct upload. Confirm on a production build.

### A.7 Secure download link for a finished PDF too large to attach

A signer's own link is spent on signing (`token_expires_at = now()`), so it cannot serve the finished PDF. New stateless link `{partyId}.{expiryEpochSeconds}.{hmac}`, HMAC key derived from the existing mandatory `CRON_SECRET` (`HMAC(CRON_SECRET, 'signing-copy-link-v1')`), valid 30 days, served by `GET /api/signing/copy/[token]` after checking the party signed and the document completed. No new env var and no new column. Rotating `CRON_SECRET` invalidates links, as for the other derived token secrets (to be written into `CLAUDE.md`). Throttled with `checkGuestTokenThrottle`, streamed, writes a `downloaded` event with `meta.via = 'copy_link'`.

### A.8 Other fixed decisions

- [ ] Draft ids: the draft id is the URL id. A new version is a new draft with the old `series_id` (the insert trigger sets `series_id = id` for a first version).
- [ ] Storage layout (bucket `signed-documents`, all private). Each upload attempt gets its own folder because uploads use `upsert: false`, so a replaced file needs a new path and the old object is deleted after the draft row points at the new one:
  - `signing_upload/{draftId}/{uploadId}/uploaded.pdf` the raw upload, kept for the evidence trail, never served to signers.
  - `signing_upload/{draftId}/{uploadId}/original.pdf` the processed original (form fields flattened, otherwise a byte copy). `original_pdf_path` and `original_sha256` on the draft point here.
  - `signing_upload/{seriesId}/{documentId}/document.pdf` the owner-signed copy every signer sees (`source_pdf_path`, `source_sha256`). This is the path `service.ts` already builds for this subject type.
  - `signing_upload/{seriesId}/{documentId}/signatures/{partyId}.png` re-encoded signature image of each person who used an image or drawing, including a copy of the owner's saved image.
  - `signing_upload/{seriesId}/{documentId}/signed.pdf` the finished copy.
  - `signing_user_signatures.image_path`: `signing_upload/user-signatures/{userId}/{imageSha256}.png` (new path per replacement, old one deleted after the row moves).
  This differs from the spec's list in two ways, both to keep the no-overwrite rule: the extra `{uploadId}` folder and the extra `uploaded.pdf`. Reported to the manager.
- [ ] Page geometry comes from `pdf-lib` on the server at confirm time, never from the browser, and is stored in `signing_upload_drafts.pages`. If a crop box or rotation cannot be read the upload is refused as unreadable.
- [ ] The owner's `Date signed`: the database fills date fields at signature time with the London date as `DD Mon YYYY` (for example `04 Dec 2026`). The owner-signed copy must be stamped before the document row exists (it needs `source_sha256`), so Send formats the same date in code with a fixed month table (never `toLocale*`, because `en-GB` prints `Sept` where SQL prints `Sep`). After the owner's signature is recorded it reads the field back and voids the document and refuses the send if the stored value differs (a signature across London midnight). The owner presses Send again.
- [ ] The owner's signing time: the live `signing_record_signature` stamps `now()` when called, so his recorded `signed_at` is the moment of Send, not the moment he ticked at step 4. Step 4's own time, address and device are held in the draft's `owner_signature` and copied into the `created` event `meta.owner_signoff`, so nothing is lost. Reported to the manager.
- [ ] Send order (any failure before the end voids the new document and leaves the draft editable and unlinked; `sent_document_id` is set last, because the draft goes read-only the moment it is set):
  1. Check super admin, draft unsent, owner sign-off present and current, fields valid, every signer has a signature field, file fingerprint matches.
  2. Build the owner-signed PDF in memory.
  3. Upload `document.pdf` and the owner's signature image.
  4. Insert `signing_documents` (kind `uploaded_document`, brand from the draft, `subject_type = 'signing_upload'`, `subject_id = series_id`, `series_key = 'uploaded_document'`, `status = 'sent'`, `context.upload` with draft id, message, original and uploaded fingerprints, page count, owner party id).
  5. Insert all parties (owner as role `company`, then signers) with signer tokens, then all `signing_fields`. All parties must exist before the owner signs, or the live function completes the document on the owner's signature alone.
  6. Write the owner's text and tick values into his fields, then call `signing_record_upload_signature` for the owner (method `sender`). Status becomes `part_signed` at once.
  7. Verify the owner's date field equals what was stamped.
  8. Void earlier unsigned versions in the series (same rule as `createSigningRequest`).
  9. Set `signing_upload_drafts.sent_document_id` with `.is('sent_document_id', null)`.
  10. Email each signer's link last, one by one, recording a `sent` event each; a failed email does not undo the document (existing behaviour) and is reported in `deliveries`.
- [ ] `part_signed` from the moment of Send: the list and badges count outside signers only. `uploadedDocumentStatus(document, parties)` (pure, `src/lib/signing/uploads/status.ts`) returns `waiting` while no outside signer has signed, `part_signed` once one has and one has not, then the document statuses as they are. `/signatures` and `SignaturePanel` use it for this kind (Release 2 stream 0 seam), or they would say "Partly signed" on a document nobody has seen.
- [ ] Super admin helper: `src/lib/signing/uploads/access.ts` exports `requireSigningUploadsAdmin()` (action and route form) and `assertSigningUploadsAdminForPage()` (page form, redirects).
- [ ] Image re-encoding uses `sharp`: `sharp(buffer, { failOn: 'error', limitInputPixels: 40_000_000 })`, `.rotate()`, `.resize({ width: 1200, height: 400, fit: 'inside', withoutEnlargement: true })`, `.png()`; metadata dropped. A decode error or a type other than PNG or JPEG by magic bytes is refused. Drawn signatures arrive as PNG data URLs and go through the same function.
- [ ] Rate limiting on public signing endpoints: `openPublicSigningRequest(request, token, { scope, maxAttempts })` (uses `checkGuestTokenThrottle`, per link and address, 15 minute window). Scopes: `signing-document` 30 (existing), `signing-fields-read` 60, `signing-field-save` 240, `signing-image` 10, `signing-complete` 10, `signing-copy` 20.

## B. Shared contracts

All types go in `src/lib/signing/uploads/*.ts` in stream 0 of Release 1 so every stream codes against real files. The pure files import nothing server-side.

### B.1 `src/lib/signing/uploads/types.ts`

```ts
import type { SigningBrand } from '@/lib/signing/types'

export const UPLOADED_DOCUMENT_KIND = 'uploaded_document' as const
export const SIGNING_UPLOAD_SUBJECT = 'signing_upload' as const
export const UPLOADED_SERIES_KEY = 'uploaded_document' as const

export const UPLOAD_FIELD_TYPES = ['signature', 'full_name', 'date_signed', 'text', 'checkbox'] as const
export type UploadFieldType = (typeof UPLOAD_FIELD_TYPES)[number]

/** Roles an outside signer can have. 'company' is only ever the owner. */
export const UPLOAD_SIGNER_ROLES = ['client', 'supplier', 'customer'] as const
export type UploadSignerRole = (typeof UPLOAD_SIGNER_ROLES)[number]

/** Fields assigned to the owner use this recipient key. */
export const OWNER_RECIPIENT_KEY = 'owner' as const

export const TEXT_FIELD_PRESETS = ['Company name', 'Company number', 'VAT number', 'Registered address', 'Job title'] as const

export type SignatureStyle = 'image' | 'typed' | 'drawn'
export type PageRotation = 0 | 90 | 180 | 270

/** A fraction of the DISPLAYED page (rotation and crop box applied), measured from its top-left. */
export interface FractionRect { x: number; y: number; width: number; height: number }

/** One page, read by pdf-lib on the server. Points (1/72 inch). */
export interface PageGeometry {
  /** 1-based. */
  page: number
  /** The crop box in PDF user space (unrotated), already intersected with the media box. */
  cropBox: { x: number; y: number; width: number; height: number }
  rotation: PageRotation
  /** Displayed size: crop width and height, swapped when rotation is 90 or 270. */
  width: number
  height: number
}

export interface DraftRecipient {
  /** Stable uuid made in the browser when the person is added. Fields point at it. */
  key: string
  name: string
  email: string
  role: UploadSignerRole
  signingForCompany: boolean
  /** Required when signingForCompany is true. */
  companyName: string | null
  /** 1-based position in the list. Used for colours and display; signing is parallel. */
  order: number
  /** Set when picked from the linked client's contacts (Release 3). */
  contactId?: string | null
}

export interface DraftField {
  /** uuid made in the browser. Becomes signing_fields.id at Send. */
  id: string
  /** A DraftRecipient.key or OWNER_RECIPIENT_KEY. */
  recipientKey: string
  type: UploadFieldType
  /** Text fields: the label shown to the filler. Others: null. */
  label: string | null
  required: boolean
  page: number
  x: number
  y: number
  width: number
  height: number
  /** Only the owner's text and tick fields carry a value in the draft (set at step 4). */
  value: string | null
}

export interface DraftOwnerSignature {
  signedAt: string
  typedName: string
  /** The exact words he agreed to. */
  agreedText: string
  ip: string | null
  userAgent: string | null
  city: string | null
  region: string | null
  country: string | null
  /** SHA-256 of the saved signature image used (null when he has no signature field). */
  signatureImageSha256: string | null
  /** What he signed: fingerprints taken at step 4. Send refuses if either has moved. */
  originalSha256: string
  fieldsSha256: string
}

export interface UploadDraft {
  id: string
  seriesId: string
  title: string
  brand: SigningBrand
  message: string | null
  vendorId: string | null
  originalPdfPath: string | null
  originalSha256: string | null
  pageCount: number | null
  pages: PageGeometry[]
  recipients: DraftRecipient[]
  fields: DraftField[]
  ownerSignedAt: string | null
  ownerSignature: DraftOwnerSignature | null
  sentDocumentId: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export type UploadListFilter = 'drafts' | 'out' | 'completed' | 'closed'

export interface UploadListRow {
  draftId: string
  seriesId: string
  title: string
  brand: SigningBrand
  /** Version number within the series (1 for a first version). */
  version: number
  documentId: string | null
  /** Draft rows: 'draft'. Sent rows: the output of uploadedDocumentStatus(). */
  status: 'draft' | 'waiting' | 'part_signed' | 'completed' | 'declined' | 'voided' | 'expired' | 'superseded'
  signerNames: string[]
  signedCount: number
  signerCount: number
  updatedAt: string
  expiresAt: string | null
  vendorName: string | null
}

/** What a signer is shown for one of their own fields. Never another signer's. */
export interface SignerField {
  id: string
  type: UploadFieldType
  label: string | null
  required: boolean
  page: number
  x: number
  y: number
  width: number
  height: number
  value: string | null
}

export type ActionResult<T = undefined> = { success?: boolean; error?: string; code?: UploadErrorCode; data?: T }

export type UploadErrorCode =
  | 'not_pdf' | 'too_large' | 'too_many_pages' | 'password_protected' | 'unreadable'
  | 'stale' | 'sent' | 'no_file' | 'not_signed_off' | 'signoff_stale'
  | 'missing_signature_field' | 'invalid_fields' | 'invalid_recipients'
  | 'no_saved_signature' | 'image_invalid' | 'image_too_large'
  | 'forbidden'
```

### B.2 `src/lib/signing/uploads/limits.ts`

```ts
export const MAX_PDF_BYTES = 20 * 1024 * 1024
export const MAX_PDF_PAGES = 100
export const MAX_SIGNATURE_IMAGE_BYTES = 2 * 1024 * 1024
export const MAX_RECIPIENTS = 6
export const MAX_FIELDS = 200
export const MAX_TEXT_VALUE_LENGTH = 500
export const MAX_MESSAGE_LENGTH = 1000
export const SIGNATURE_IMAGE_MAX_WIDTH = 1200
export const SIGNATURE_IMAGE_MAX_HEIGHT = 400
export const ATTACH_LIMIT_BYTES = { graph: 3 * 1024 * 1024, resend: 10 * 1024 * 1024 } as const
export const COPY_LINK_DAYS = 30
export const SIGNED_DOCUMENTS_UPLOAD_PREFIX = 'signing_upload'
```

### B.3 `src/lib/signing/uploads/geometry.ts` (pure)

```ts
import type { FractionRect, PageGeometry, PageRotation } from './types'

export interface PdfRect {
  /** User-space coordinates of the BOTTOM-LEFT corner of the field as the reader sees it. */
  x: number
  y: number
  /** Size in the reader's orientation (not swapped back). */
  width: number
  height: number
  /** Pass to pdf-lib as degrees(rotate) for text and images so they read upright. */
  rotate: PageRotation
}

/** Displayed size of a page from its crop box and rotation. */
export function displayedSize(cropBox: { width: number; height: number }, rotation: PageRotation): { width: number; height: number }

/** Fractions from the displayed page's top-left to a PDF rectangle (rules below). */
export function fractionToPdfRect(rect: FractionRect, page: PageGeometry): PdfRect

/** Inverse, for tests and for clicks on a rendered page. */
export function pdfPointToFraction(point: { x: number; y: number }, page: PageGeometry): { x: number; y: number }

/** Clamp a rectangle to the page and to a minimum size per field type. */
export function clampFraction(rect: FractionRect, min: { width: number; height: number }): FractionRect
```

Rules `fractionToPdfRect` follows (the one place this maths lives). Let `cb` be the crop box (origin `cb.x, cb.y`, size `cw`, `ch`), `R` the rotation (clockwise degrees), `W`,`H` the displayed size, and the field in displayed points `u = fx*W` from the left, `v = fy*H` from the top, `dw = fw*W`, `dh = fh*H`. The reader's bottom-left corner is the displayed point `(u, v + dh)`. Convert a displayed point `(a, b)` (from left, from top) to user space relative to the crop origin:

| R | x | y |
|---|---|---|
| 0 | `a` | `ch - b` |
| 90 | `b` | `a` |
| 180 | `cw - a` | `b` |
| 270 | `cw - b` | `ch - a` |

Add `cb.x`, `cb.y`. Return `width = dw`, `height = dh`, `rotate = R`. pdf-lib's `drawText({ x, y, rotate: degrees(R) })` and `drawImage({ x, y, width, height, rotate: degrees(R) })` rotate about the lower-left, so the same anchor works for both (derived: the page is shown rotated clockwise by R, so content is drawn anticlockwise by R). Tests cover all four rotations with a non-zero crop origin and a non-A4 size, plus a round trip.

### B.4 Other pure modules

```ts
// src/lib/signing/uploads/fields.ts
export const MIN_FIELD_SIZE: Record<UploadFieldType, { width: number; height: number }>   // fractions
export const DEFAULT_FIELD_SIZE: Record<UploadFieldType, { width: number; height: number }>
export function newDraftField(input: { type: UploadFieldType; recipientKey: string; page: number; x: number; y: number; label?: string | null }): DraftField
export interface FieldProblem { fieldId: string | null; recipientKey: string | null; message: string; blocking: boolean }
/** Blocking: signer without a signature field, field outside page or page number past pageCount, text field with no label, field for a missing recipient, more than MAX_FIELDS. Warning (blocking:false): signer with no date_signed field. */
export function checkDraftFields(input: { fields: DraftField[]; recipients: DraftRecipient[]; pageCount: number; ownerHasSavedSignature: boolean }): FieldProblem[]
export function fieldsFingerprintInput(fields: DraftField[]): string   // stable JSON used for the sha256 in DraftOwnerSignature.fieldsSha256
export const SIGNER_COLOURS: readonly ['info', 'success', 'warning', 'primary', 'danger', 'neutral']  // names only
export const SIGNER_COLOUR_CLASSES: Record<(typeof SIGNER_COLOURS)[number], { box: string; badge: string; dot: string }>  // WHOLE class strings from existing tokens, never built at runtime

// src/lib/signing/uploads/dates.ts
/** '04 Dec 2026' from an instant, London date, fixed English month table. Matches to_char(..., 'DD Mon YYYY'). */
export function formatUploadSignedDate(instant: Date): string

// src/lib/signing/uploads/status.ts
export type UploadedDocumentStatus = 'waiting' | 'part_signed' | 'completed' | 'declined' | 'voided' | 'expired' | 'superseded'
export function uploadedDocumentStatus(document: { status: SigningDocumentStatus }, parties: Array<{ role: string; status: SigningPartyStatus }>): UploadedDocumentStatus
export const UPLOADED_STATUS_LABEL: Record<UploadedDocumentStatus, string>
export const UPLOADED_STATUS_TONE: Record<UploadedDocumentStatus, 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'>

// src/lib/signing/uploads/wording.ts
export function uploadedOwnerAgreementText(title: string): string   // 'I have read "{title}" and I agree to it. I understand that signing here has the same effect as signing it by hand.'
export const uploadedSignerAgreementText: typeof uploadedOwnerAgreementText
```

`SIGNER_COLOUR_CLASSES` uses the status tokens already in `globals.css` (for example `border-info bg-info-soft`); the builder looks up the real names in `src/app/globals.css`, and `tests/guards/design-tokens.test.ts` stays green with no baseline change.

### B.5 Server actions (all `'use server'`, all return `ActionResult<...>`, all begin with `requireSigningUploadsAdmin()`)

Release 1, `src/app/actions/signing-uploads.ts`:

```ts
createUploadDraft(input: { title: string; brand: SigningBrand; seriesId?: string }): Promise<ActionResult<{ draftId: string }>>
requestDraftFileUpload(input: { draftId: string; fileName: string; fileSize: number }): Promise<ActionResult<{ uploadId: string; path: string; token: string }>>
confirmDraftFileUpload(input: { draftId: string; uploadId: string }): Promise<ActionResult<{ draft: UploadDraft }>>   // code: not_pdf | too_large | too_many_pages | password_protected | unreadable
getUploadDraft(draftId: string): Promise<ActionResult<UploadDraft>>
listUploadDrafts(filter: UploadListFilter): Promise<ActionResult<{ rows: UploadListRow[]; truncated: boolean }>>   // newest 100
updateDraftDetails(input: { draftId: string; expectedUpdatedAt: string; title?: string; brand?: SigningBrand; message?: string | null; vendorId?: string | null }): Promise<ActionResult<{ draft: UploadDraft }>>
saveDraftRecipients(input: { draftId: string; expectedUpdatedAt: string; recipients: DraftRecipient[] }): Promise<ActionResult<{ draft: UploadDraft }>>
saveDraftFields(input: { draftId: string; expectedUpdatedAt: string; fields: DraftField[] }): Promise<ActionResult<{ draft: UploadDraft }>>
deleteUploadDraft(input: { draftId: string }): Promise<ActionResult>
```

`expectedUpdatedAt` is compared with `.eq('updated_at', expected)` on the update; no row back means `code: 'stale'` ("Someone changed this draft. Reload."). A sent draft returns `code: 'sent'`. Changing the file, people or fields clears the owner's sign-off in the database trigger; the action returns the draft as it now stands so the screen shows "sign again".

Release 1, `src/app/actions/signing-upload-signature.ts`:

```ts
getMySavedSignature(): Promise<ActionResult<{ hasSignature: boolean; updatedAt: string | null; previewUrl: string | null }>>   // previewUrl: signed URL, 10 minutes
saveMySignatureImage(formData: FormData): Promise<ActionResult<{ updatedAt: string; previewUrl: string }>>   // field 'file', PNG or JPEG, max 2 MB, re-encoded
removeMySignatureImage(): Promise<ActionResult>
```

Release 2, `src/app/actions/signing-upload-send.ts`:

```ts
signOwnerPart(input: { draftId: string; expectedUpdatedAt: string; typedName: string; agreed: true; agreedText: string; values: Record<string, string> }): Promise<ActionResult<{ draft: UploadDraft }>>   // values keyed by the owner's field ids; writes fields[].value and the sign-off in ONE update
sendUploadedDocument(input: { draftId: string; expectedUpdatedAt: string }): Promise<ActionResult<{ documentId: string; deliveries: PartyDelivery[] }>>   // code: not_signed_off | signoff_stale | missing_signature_field | stale | sent
```

Release 2, `src/app/actions/signing-upload-manage.ts`:

```ts
getUploadedDocumentRecord(draftId: string): Promise<ActionResult<UploadedDocumentRecord>>   // draft + SigningDocumentSummary + fields (values) + events + version history
withdrawUploadedDocument(input: { documentId: string; reason: string }): Promise<ActionResult>   // voidSigningDocument, then email signers who had already signed
startNewVersion(input: { documentId: string }): Promise<ActionResult<{ draftId: string }>>        // copies recipients and fields into a new draft in the same series; no owner sign-off
sendUploadedReminder(partyId: string): Promise<ActionResult>   // thin wrapper over the existing sendSigningReminder
```

`UploadedDocumentRecord` is defined by Release 2 stream 0 in `src/lib/signing/uploads/record-types.ts`, published before the streams start.

Release 3, `src/app/actions/signing-upload-client.ts`:

```ts
listUploadedDocumentsForClient(vendorId: string): Promise<ActionResult<UploadListRow[]>>
getClientContactsForSigning(vendorId: string): Promise<ActionResult<Array<{ id: string; name: string | null; email: string; role: string | null; isPrimary: boolean }>>>
```

Existing actions reused unchanged: `voidSigningRequest`, `sendSigningReminder`, `getSigningDocumentsForSubject`, `getSigningOverview` (these now honour `superAdminOnly` through `staff.ts`).

### B.6 Routes

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/signing/uploads/[draftId]/file` | super admin session | none | `200 application/pdf`, streamed, `Cache-Control: private, no-store`, the draft's `original.pdf` checked against `original_sha256`; 401, 403, 404 |
| `GET /api/signing/uploads/[draftId]/preview` (R2) | super admin | none | the owner-signed copy built in memory, streamed; 409 if the sign-off is missing |
| `GET /api/signing/documents/[id]/pdf` (existing) | `canViewSigningKind` (now honours `superAdminOnly`) | none | switched to streaming in R2 stream 0 |
| `GET /api/sign/[token]/document` (existing) | link | none | switched to streaming in R2 stream 0; still records `document_viewed_at` |
| `GET /api/sign/[token]/fields` (R2) | link, state `ready`, document served | none | `{ success: true, fields: SignerField[], agreedText: string, party: { name: string; signingForCompany: boolean; companyName: string \| null; jobTitle: string \| null } }` |
| `PUT /api/sign/[token]/fields/[fieldId]` (R2) | link, state `ready` | `{ value: string }` | `{ success: true, savedAt: string }`; refuses a field that is not the caller's, a type other than `text` or `checkbox`, a value over 500 characters, a checkbox value other than `'true'` or `'false'` (`400 VALIDATION_ERROR`, `403 REFUSED`) |
| `POST /api/sign/[token]/signature-image` (R2) | link, state `ready`, party pending | multipart field `file`, or JSON `{ dataUrl }`; max 2 MB | `{ success: true, sha256: string }`; stored at `signatures/{partyId}.png` with `upsert: true` while the party is pending; `400` for a non-image |
| `POST /api/sign/[token]/complete` (R2) | link, state `ready`, document served | `{ typed_name, agreed: true, agreed_text, signature: { style } \| null, values: Record<string,string>, job_title?, company_name?, authority_confirmed? }` | `201 { success: true, signed: true, completed: boolean }`; RPC refusals (`required_fields_missing` with `field_ids`, `signature_style_missing`, `signature_image_missing`, `authority_not_confirmed`, `job_title_missing`, plus the live reasons) map to plain messages |
| `GET /api/signing/copy/[token]` (R2) | derived HMAC link (A.7) | none | streamed finished PDF, or a plain 404 text; throttled |

Every public route uses `openPublicSigningRequest` and the existing `signingJson`, `signingError` and `signingServerError` helpers, never caches, fails closed, and on our own fault returns `signingServerError(...)` (log, `reportCronFailure`, plain message). Public routes are `runtime = 'nodejs'`, `dynamic = 'force-dynamic'`; `complete` sets `maxDuration = 120`.

### B.7 Events

Existing events are used as today. New: `field_saved` (`meta: { field_id, type, length }`, never the value, written by the PUT route) and `signature_added` (written by the database function, `meta: { style, image_sha256 }`). Extra `meta` keys on existing events:

- `created`: `{ version, source_sha256, kind, original_sha256, uploaded_sha256, draft_id, page_count, owner_signoff: { signed_at, ip, user_agent, city, region, country } }`.
- `sent`: `{ to }` as today; copies: `{ what: 'signed_copy', to, via: 'attachment' | 'link' }`, `{ what: 'owner_copy', to }`, `{ what: 'withdrawn_notice', to }`.
- `finalised`: `{ final_sha256, source_sha256 }`.
- `downloaded`: `{ signed: boolean, via?: 'copy_link' }`.
- `voided`: `{ reason }` and `{ reason: 'Replaced by version N', replaced_by }` as today.

### B.8 Viewer and canvas component contracts (Release 1 stream D; Release 2 reuses `PdfPages`)

```tsx
// src/components/features/signing/uploaded/PdfPages.tsx ('use client', dynamic-imported, no SSR)
export interface PdfPagesProps {
  /** The bytes, fetched once by the caller and kept in memory (a copy is passed to pdf.js, which detaches what it is given). */
  data: ArrayBuffer
  pages: PageGeometry[]
  /** Pixel width of the page column. Pages keep the aspect ratio of PageGeometry. */
  width: number
  renderOverlay?: (page: PageGeometry, pixelSize: { width: number; height: number }) => React.ReactNode
  onPageVisible?: (page: number) => void
  onLoadError?: (message: string) => void
}
// src/components/features/signing/uploaded/FieldCanvas.tsx (placement layer, wizard step 3)
export interface FieldCanvasProps {
  pageSize: { width: number; height: number }      // pixels
  page: number
  fields: DraftField[]
  recipients: DraftRecipient[]                       // for colours
  selectedId: string | null
  tool: { type: UploadFieldType; recipientKey: string; label?: string | null } | null   // click to place
  onPlace(field: DraftField): void
  onChange(field: DraftField): void                  // move or resize, already clamped
  onSelect(id: string | null): void
  onDelete(id: string): void
}
// src/components/features/signing/uploaded/usePdfBytes.ts
export function usePdfBytes(url: string): { data: ArrayBuffer | null; error: string | null; loading: boolean }
```

## C. Release 1: upload, drafts, the section, steps 1 to 3, saved signature

Result: the owner can upload a PDF, add people, place fields and save drafts. Nothing can be sent. Deployable on its own. Needs both migrations applied (tables and the kind), so Release 2 needs no further migration step.

Order: stream 0 alone, then streams A, B, C, D at the same time, then the single-agent close-out. No file appears in two streams.

### C.0 Before anything: the database and types

- [ ] The two migrations are reviewed (the `prod-migrate` packet is the manager's job) and, once the owner approves, applied to production before the first merge. Both are additive and backwards compatible with the deployed code.
- [ ] `src/types/database.generated.ts` is regenerated in stream 0 after the apply (`npx supabase gen types typescript --project-id tfcasgxopxegwrabvwat --schema public`). `npx tsx scripts/security/assert-anon-surface.ts` runs after the apply.
- [ ] If the apply is not yet approved when streams start, streams run only their own test files (`npx vitest run <paths>`). The Supabase clients are untyped, so `tsc` is unaffected. These fail until the types are regenerated and must not be fixed by hand-editing the generated file: `tests/guards/query-columns.test.ts` (columns of `signing_upload_drafts`, `signing_fields`, `signing_user_signatures` and the new `signing_parties` columns) and `tests/guards/mcp-manifest.test.ts` (tables list). The close-out agent runs the whole suite after regeneration.
- [ ] `scripts/testing/document-signing-postgres.py` must be extended for the new tables, triggers and function (field guard, draft sign-off clearing, required-field refusals, live function unchanged). That work belongs to the database agent and sits outside this plan; the Release 1 gate runs `npm run test:pg` and fails if it was not done.

### C.1 Stream 0: foundations (one agent, alone, first)

- [ ] `package.json` and `package-lock.json`: add `react-pdf@10.4.1`, `pdfjs-dist@5.4.296`, `@pdf-lib/fontkit@1.1.1` (exact versions). Run `npm ls pdfjs-dist react-pdf`, record the tree in the PR, and confirm the `officeparser` tests still pass.
- [ ] `next.config.mjs`: add `'@pdf-lib/fontkit'` to `serverExternalPackages`.
- [ ] `public/pdfjs/cmaps/` and `public/pdfjs/standard_fonts/` copied from `node_modules/pdfjs-dist/` (and `pdf.worker.min.mjs` only if the `new URL` route fails); `tests/lib/signing/uploads/pdfjs-assets.test.ts` asserts the installed version is `5.4.296` and the copied folders list the same files.
- [ ] `src/lib/signing/types.ts`: append `'uploaded_document'` to `SIGNING_KINDS`, `'signing_upload'` to `SIGNING_SUBJECT_TYPES`, `'field_saved'` and `'signature_added'` to `SIGNING_EVENTS` (same order as the migration); update the header comment; add `SigningFieldRow`; extend `SigningPartyRow` with `signature_style`, `signature_image_path`, `signature_image_sha256`, `job_title`, `company_name`, `signing_for_company`, `authority_confirmed`.
- [ ] `src/lib/signing/kinds.ts`: add `superAdminOnly?: boolean` to `SigningKindDefinition` with a doc comment; add the `uploaded_document` entry: label `Uploaded document`, mode `sign`, default brand `staff` (the document's own brand wins), `subjectType: 'signing_upload'`, `signerRoles: ['client', 'supplier', 'customer']`, `companySigns: false`, `source: 'generator'`, both permissions `{ module: 'roles', action: 'manage' }`, `superAdminOnly: true`, `agreementWording` from `uploadedOwnerAgreementText`, sender notified on completion.
- [ ] `src/lib/signing/staff.ts`: `canSendSigningKind`, `canViewSigningKind` and `viewableSigningKinds` honour `superAdminOnly` through `PermissionService.isSuperAdmin(userId)`; a failed lookup refuses; with no `userId` the current user is read. Unit test.
- [ ] `src/lib/signing/completion-hooks.ts`: add `uploaded_document: recordOnly`.
- [ ] `src/lib/signing/subjects.ts`: add `signing_upload` to `FALLBACK_PATHS` (`/documents-to-sign`), the single switch and the batch switch (label = title of the latest draft in the series; path `/documents-to-sign/series/{subject_id}`; batch read `.in('series_id', ids)` newest first, `.limit(1000)`).
- [ ] `src/lib/signing/subject-state.ts`: `case 'signing_upload': return null`.
- [ ] Anything else `npx tsc --noEmit` reports after the type change (exhaustive `Record<...>` maps and switches).
- [ ] `src/ds/shell/SidebarNav.tsx`: the nav entry (A.3); update `tests/components/Sidebar.test.tsx` and `tests/components/nav-gating.test.ts` if they count items.
- [ ] `src/lib/signing/uploads/`: create `types.ts`, `limits.ts`, `geometry.ts`, `fields.ts`, `dates.ts`, `status.ts`, `wording.ts` as in section B, with tests in `tests/lib/signing/uploads/`: `geometry.test.ts` (four rotations, non-zero crop origin, landscape, Letter, 595.28 by 841.89, round trip, clamp), `fields.test.ts` (each blocking and warning rule, fingerprint stable under key order), `dates.test.ts` (an instant just after midnight UTC in summer is the next London day under both zones, September prints `Sep`, December `Dec`), `status.test.ts` (only the owner signed is `waiting`).
- [ ] `src/lib/signing/uploads/access.ts` with `requireSigningUploadsAdmin()` and `assertSigningUploadsAdminForPage()`, and `tests/lib/signing/uploads/access.test.ts` (no session, non-super-admin, lookup throws: all refuse).
- [ ] `tests/guards/signing.test.ts` changes (A.4) and the new `tests/guards/signing-uploads.test.ts`.
- [ ] `src/types/database.generated.ts` regenerated (C.0).
- [ ] Done when `npx tsc --noEmit`, `npm run lint`, `npm test` and `npm run test:utc` are green (except the two guards named in C.0 if the apply is pending) and the stream 0 commit is on the branch for the others to start from.

### C.2 Stream A: upload engine and drafts (server, no UI)

All new files:

- [ ] `src/lib/signing/uploads/pdf-inspect.ts`: `inspectPdf(bytes: Buffer): Promise<{ ok: true; pages: PageGeometry[]; flattened: Buffer | null; hadForm: boolean } | { ok: false; code: 'not_pdf' | 'too_large' | 'too_many_pages' | 'password_protected' | 'unreadable' }>`. Checks `%PDF-` magic bytes (not the file name), size, `PDFDocument.load(bytes, { ignoreEncryption: false })` (an `EncryptedPDFError` is `password_protected`), page count, crop box and rotation of every page, and flattens form fields with `getForm().flatten()` (a flatten failure on a document that has fields is `unreadable`, not a silent skip).
- [ ] `src/lib/signing/uploads/storage.ts`: path builders (A.8), `isPathOwnedByDraft(path, draftId)`, `readObject(path, sha256?)`, `copyObject`, `removeObjects`. Writes use `settleWrite` or read the error.
- [ ] `src/lib/signing/uploads/images.ts`: `normaliseSignatureImage(input: Buffer): Promise<{ png: Buffer; sha256: string }>` throwing a typed `SignatureImageError` with code `image_invalid` or `image_too_large` (A.8 settings). Shared with Release 2.
- [ ] `src/lib/signing/uploads/drafts.ts`: `createDraft`, `getDraft`, `listDrafts(filter)`, `updateDetails`, `saveRecipients`, `saveFields`, `deleteDraft`, `confirmFileUpload`. Hand-mapped `snake_case` to `camelCase`. Zod validation (recipients: email, name length, at most 6; fields: `checkDraftFields`). Reads use explicit columns and `.limit(100)` or less; the list reads drafts and their documents in two plain reads (no embeds).
- [ ] `src/lib/signing/uploads/saved-signature.ts`: read, save (normalise, upload to a new path, upsert the row, delete the old object), remove.
- [ ] `src/app/actions/signing-uploads.ts` and `src/app/actions/signing-upload-signature.ts` as in B.5. Each action: `requireSigningUploadsAdmin()`, Zod, service call, `logAuditEvent` (`resource_type: 'signing_upload_draft'`, operations `create`, `upload`, `update`, `delete`, `save_signature`), `revalidatePath('/documents-to-sign')`, plain messages per `UploadErrorCode`.
- [ ] `src/lib/signing/uploads/stream.ts`: `pdfStreamResponse(bytes: Buffer, init?: { fileName?: string; disposition?: 'inline' | 'attachment' }): Response`, 64 KB chunks via `ReadableStream`, no `Content-Length`.
- [ ] `src/app/api/signing/uploads/[draftId]/file/route.ts`: GET as in B.6.

Tests (`tests/lib/signing/uploads/`, `tests/actions/`, `tests/api/signing/`); server tests touching `pdf-lib` or `sharp` start with `// @vitest-environment node`:

- [ ] `pdf-inspect.test.ts`: fixtures built with `pdf-lib` in the test (no binary files): a plain PDF, landscape, rotated 90 and 270, a crop box, Letter, a PDF with a form field (flattened result has no fields), an encrypted PDF (refused), text with a `.pdf` name (refused), 101 pages (refused), a truncated PDF (`unreadable`).
- [ ] `images.test.ts`: a real PNG and a real JPEG pass and come back PNG with metadata gone; a text file renamed `.png`, a GIF, an SVG and a 3 MB image are refused.
- [ ] `signing-uploads.test.ts` (actions): every action refuses a non-super-admin and no session; `requestDraftFileUpload` refuses over 20 MB and a non-PDF name; `confirmDraftFileUpload` refuses a path outside the draft's folder, a size over the limit measured on the stored object (not the claim), and each inspect code; a stale `expectedUpdatedAt` returns `stale`; a sent draft returns `sent`; a failing storage write returns an error and leaves the draft on the old file; a failing database write returns an error and not success.
- [ ] `signing-upload-signature.test.ts`: refusals as above; replacing a signature moves the path and removes the old object; a failing upload leaves the row untouched.
- [ ] `stream.test.ts`: body is a `ReadableStream`, no `Content-Length`, equals the input bytes.
- [ ] `upload-file-route.test.ts`: 401, 403, 404, 200 with the correct bytes; a fingerprint mismatch returns a plain error and raises the alert.
- Done when the above pass in both zones, `npx tsc --noEmit` and lint are clean for these files, and a script `scripts/testing/signing-uploads-smoke.ts` (dry run by default, mutation only with `RUN_SIGNING_UPLOADS_SMOKE=true`, never run against production) can create a draft, upload the fixture and confirm it against a local or preview project.

### C.3 Stream B: the section's pages

- [ ] `src/app/(authenticated)/documents-to-sign/page.tsx`: `PageLayout` once, title `Documents to Sign`, subtitle `Upload a PDF, place the fields and send it to be signed`, header actions `New Document` (`LinkButton`, primary) and `Settings` (secondary); tabs by `?show=` (`Drafts`, `Out for Signing`, `Completed`, `Declined or Withdrawn`) with the `active` override as `/signatures` does; `assertSigningUploadsAdminForPage()`; rows from `listUploadDrafts`; a failed load shows `Alert tone="danger"`, never an empty list; `Empty` with `size="sm"` per tab.
- [ ] `loading.tsx` in `documents-to-sign/`, `new/`, `[id]/`, `settings/`, `series/[seriesId]/`, each `<PageLoading />`.
- [ ] `new/page.tsx`: a small server action form (`FormFooter`) taking a title and brand, calling `createUploadDraft` and redirecting to `/documents-to-sign/{id}`. Default brand Orange Jelly; The Anchor offered with a one-line explanation. An `Alert tone="info"` says it is not for deeds, wills or anything needing a witness.
- [ ] `[id]/page.tsx`: loads the draft with `getUploadDraft`; unsent renders `<UploadWizard draft={draft} ownerHasSavedSignature={...} />` (stream C); sent renders a read-only summary `Card` in Release 1 (Release 2 stream E replaces this branch with the record view). `backButton` "Back to Documents to Sign".
- [ ] `settings/page.tsx`: renders `<SavedSignatureSettings />`, `containerSize="md"`, back button.
- [ ] `series/[seriesId]/page.tsx`: finds the newest draft in the series and `redirect()`s; a missing series is `notFound()`.
- [ ] `_shared/list-ui.ts`: `UPLOAD_LIST_FILTERS` (label, empty text, mapped `UploadListFilter`) and `formatUploadRowSubtitle(row)` (pure, dates through `formatDateInLondon`).
- [ ] `src/components/features/signing/uploaded/UploadList.tsx`: rows with `Badge` (tones from `UPLOADED_STATUS_TONE`), signer names, "2 of 3 signed", dates, an `Open` `LinkButton`, and for drafts a `Delete` opening `ConfirmDialog` ("Delete Draft", confirm `Delete`, dismiss `Cancel`, danger) that calls `deleteUploadDraft`.
- [ ] `src/components/features/signing/uploaded/SavedSignatureSettings.tsx` ('use client'): shows the saved image (`previewUrl`), `FileButton` for PNG or JPEG (client check of type and 2 MB first), `Remove` with `ConfirmDialog`, error `Alert`, `toast` on success; uses stream A's actions.

Contract for stream C: `UploadWizard` is exported from `src/components/features/signing/uploaded/wizard/UploadWizard.tsx` with props `{ draft: UploadDraft; ownerHasSavedSignature: boolean }`. Until it lands, stream B tests mock that module path.

Tests: `tests/app/documents-to-sign-pages.test.tsx` (each tab renders; a failed load shows the danger alert and not an empty list; a non-super-admin is redirected to `/unauthorized`; `[id]` renders the wizard for an unsent draft and the summary for a sent one; the series page redirects to the newest draft), `tests/components/signing/UploadList.test.tsx` (badge tones, delete confirm, failure shows the error), `tests/components/signing/SavedSignatureSettings.test.tsx` (wrong type and size refused before any call; success shows the preview; failure keeps the old image).

Done when the section opens from the sidebar for a super admin, `npx vitest run tests/guards/page-contract.test.ts tests/guards/design-tokens.test.ts` passes with no baseline change, and every folder has a `loading.tsx`.

### C.4 Stream C: the preparation wizard, steps 1 to 3

All under `src/components/features/signing/uploaded/wizard/`. Grep for `UploadWizard` first: no component of these names exists, so this is not a dead duplicate.

- [ ] `UploadWizard.tsx` ('use client'): `Stepper` from `@/ds` with five steps (Upload, Who signs, Place fields, Sign your part, Review and send); steps 4 and 5 are disabled with the text "Coming next" until Release 2 stream E, so Release 1 ships a truthful screen. Holds the draft in state, passes `expectedUpdatedAt` on every save and replaces the draft with what the action returns; on `stale` shows a danger `Alert` with `Try Again` that reloads. Step 3 is desktop only: below `lg` an `Alert tone="info"` says "Placing fields needs a larger screen" with a link back to step 2.
- [ ] `useDraftSave.ts`: debounced save (800 ms) for fields and recipients with a visible "Saving" and "Saved" state and a retry on failure. A failed save keeps the unsaved changes on screen with a danger `Alert`; nothing is dropped silently.
- [ ] `UploadStep.tsx`: title, brand `Segmented`, `FileUpload` drop zone (PDF), client checks (type, 20 MB) before anything is sent, then `requestDraftFileUpload`, `supabase.storage.from('signed-documents').uploadToSignedUrl(path, token, file, { upsert: false, contentType: 'application/pdf' })` with the browser Supabase client (pattern: `receiptUploadClient.ts`), then `confirmDraftFileUpload`. `ProgressBar` for progress; each refusal code has its own plain message ("This PDF is password protected. Remove the password and upload it again."). Replacing a file warns that fields on pages that no longer exist are dropped and his sign-off is cleared.
- [ ] `SignersStep.tsx`: the owner shown first and fixed ("You, for {brand name}"); outside signers with name, email, role `Select` (Client, Supplier, Customer), a `Segmented` "Private individual / For a company" with company name when the latter; add and remove (at most 6); inline validation (email shape, duplicates); colours from `SIGNER_COLOUR_CLASSES`.
- [ ] `FieldPlacementStep.tsx`: side panel of field types with a "who is it for" `Select`, preset labels for text fields (`TEXT_FIELD_PRESETS`) plus a free label, a required `Switch`, the page column from stream D's `PdfPagesLazy` with `FieldCanvas` as overlay, a per-person checklist ("Sam: signature, name; no date field" warning), and a `Continue` disabled while `checkDraftFields` returns a blocking problem, with the reasons listed.
- [ ] `wizard-state.ts` (pure reducer): add, move, resize, delete, relabel, reassign; drop fields when a recipient is removed or a page disappears. Unit tested.

Stream C codes against stream D's `PdfPagesLazy`, `FieldCanvas` and `usePdfBytes` (B.8) and stream A's actions (B.5), using test doubles at those paths until they exist.

Tests (`tests/components/signing/wizard/`): `UploadStep.test.tsx` (not a PDF and over 20 MB refused without a server call; the three-call order; a failure at each of the three calls shows its own message and leaves the draft unchanged; success moves to step 2), `SignersStep.test.tsx` (add, remove, individual versus company with company name required, maximum, duplicate email), `FieldPlacementStep.test.tsx` (Continue disabled until each signer has a signature field; the date warning does not block; removing a person removes their fields after a confirm), `wizard-state.test.ts`, `UploadWizard.test.tsx` (a stale save shows the alert and reloads; a failed save keeps the edits on screen).

Done when the tests pass in both zones, the control-names and design-token guards pass, and a 390 px window shows the larger-screen message for step 3 with nothing overflowing on steps 1 and 2.

### C.5 Stream D: the PDF viewer and placement canvas (client, no server)

Under `src/components/features/signing/uploaded/`:

- [ ] `pdfjs-setup.ts` ('use client'): sets `GlobalWorkerOptions.workerSrc` once with `new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()` and exports the shared `options` object (A.1 a). Never runs on the server.
- [ ] `PdfPages.tsx` and `PdfPagesLazy.tsx`: the first is the react-pdf `Document` with one `Page` per page (`renderTextLayer={false}`, `renderAnnotationLayer={false}`, canvas only), lazy rendering by visibility (an `IntersectionObserver` with a one page margin) so a 100 page file does not draw 100 canvases, page boxes sized from `PageGeometry` so the layout does not jump, a `renderOverlay` slot per page. `PdfPagesLazy` is the `next/dynamic(..., { ssr: false })` wrapper other code imports. It copies the `ArrayBuffer` before giving it to pdf.js.
- [ ] `usePdfBytes.ts`: one `fetch` with `cache: 'no-store'`, bytes held in memory, an error string on a non-200 ("The document could not be loaded"), cancelled on unmount, never re-fetched on re-render (each fetch of the signer's document route counts as the document being served).
- [ ] `FieldCanvas.tsx`: pointer-event based (no new dependency): click to place the selected tool at the default size, drag to move, drag handles to resize, Delete key and a small button to remove, arrow-key nudge with `Shift` for a larger step, all clamped by `clampFraction` and `MIN_FIELD_SIZE`; each field is a labelled button (accessible name "Signature for Sam, page 2"); the selected field shows its handles; colours from `SIGNER_COLOUR_CLASSES`.
- [ ] `canvas-math.ts` (pure): pixel to fraction and back, resize handle maths, nudge. Unit tested.
- [ ] `FieldBox.tsx`: the visual of one field (type icon, short label, required marker), used by the canvas now and the signer's page later.

Tests (`tests/components/signing/uploaded/`): `canvas-math.test.ts`; `FieldCanvas.test.tsx` (place, drag, resize, keyboard, clamp at the edges, delete, ignores clicks when no tool is selected); `usePdfBytes.test.ts` (one fetch, error on 404, abort); `PdfPages.test.tsx` with `react-pdf` mocked (pdf.js does not run in jsdom): one box per page at the right aspect ratio, lazy pages draw only when visible, overlay receives the right pixel size; `pdfjs-setup` is a no-op on the server.

Done when the tests pass in both zones and a manual browser check shows a real multi-page PDF, a rotated page and a landscape page rendering and accepting field placement (section F).

### C.6 Release 1 close-out (one agent, after streams A to D are merged on the branch)

- [ ] `npm run mcp:manifest`; commit `src/lib/mcp/generated/`. Review the classing of each new action with `npm run mcp:manifest -- --why <module.action>`: `getUploadDraft`, `listUploadDrafts`, `getMySavedSignature` read; the rest write. Correct in `src/lib/mcp/action-overrides.ts` only where the check is wrong. Add one paragraph to `docs/agent-mcp.md`: agents can read drafts but cannot upload a PDF (a browser-to-storage flow), and `saveMySignatureImage` takes `FormData`, which MCP cannot supply.
- [ ] `tests/guards/design-tokens.test.ts` and `page-contract.test.ts`: no baseline raised.
- [ ] `docs/standards/UI_UX.md`: a status row for `UPLOADED_STATUS_LABEL` and `UPLOADED_STATUS_TONE` (`tests/guards/status-map-docs.test.ts`), and `SIGNER_COLOUR_CLASSES` if the guard's pattern matches it.
- [ ] `CLAUDE.md` signing rule: uploaded documents live in `/documents-to-sign`; signature images exist for this kind only (owner decision 4 December 2026). Check `Anchor-Systems/Systems map.md`: expected no change (nothing here is shared with the website or the till); say so in the PR.
- [ ] Run section F.

## D. Release 2: owner signing, Send, the signer's page, stamping, finished copies

Result: the whole flow works. No migration (Release 1 applied both). Order: stream 0 alone, then streams A to F at the same time, then close-out. This release replaces Release 1's placeholders (steps 4 and 5, the sent branch of `[id]`).

### D.0 Stream 0: foundations for Release 2 (one agent, alone)

- [ ] `src/lib/signing/errors.ts` and `src/lib/signing/internal.ts` (new): move out of `service.ts` and export `SigningError`, `AdminClient`, `NO_EVIDENCE`, `alertSigningFault`, `insertEvent`, `loadDocument`, `loadParties`, `isAlreadyExistsError`; `service.ts` imports and re-exports them (behaviour unchanged, existing tests unchanged). This avoids import cycles with `uploads/`.
- [ ] `src/lib/signing/service.ts` seams, each one line plus an import, fixed signatures (new logic is in `uploads/`):
  - `emailRoutingFor(document)`: for `kind === 'uploaded_document'`, `brand === 'staff'` returns `invoiceEmailRouting()` and `brand === 'guest'` returns `{}`; keyed on kind and brand, not subject type.
  - `sendSigningLinkEmail`: for the kind, builds the email with `buildUploadedRequestEmail(...)` (stream F) so the personal message and sender name are included.
  - `finaliseSigningDocument`: before the HTML render branch, `if (document.kind === 'uploaded_document') { finalBuffer = await buildUploadedFinalPdf({ admin, document, parties, source }) }` (stream A, from `uploads/final-build.ts`, which must not import `service.ts`; `source` is the already fingerprint-checked `readSourcePdf` buffer).
  - `sendCompletedCopies`: `if (document.kind === 'uploaded_document') return sendUploadedCopies({ admin, document })` (stream F, `uploads/copies.ts`, importing only `internal.ts` and `emailService`).
  - Export `readFinalPdf` and `emailRoutingFor` for reuse.
- [ ] `src/lib/email/emailService.ts`: export `resolveEmailProvider(pin?: 'graph' | 'resend'): 'graph' | 'resend'`.
- [ ] Switch `src/app/api/sign/[token]/document/route.ts` and `src/app/api/signing/documents/[id]/pdf/route.ts` to `pdfStreamResponse` for every kind (tests updated: body equals bytes, no `Content-Length`).
- [ ] `src/components/features/signing/status-ui.ts`: add `signingDocumentStatusFor(document, parties)` returning `{ label, tone }`, delegating to `uploadedDocumentStatus` for the new kind and to the existing maps otherwise; use it in `src/app/(authenticated)/signatures/page.tsx` and `src/components/features/signing/SignaturePanel.tsx` (one line each). `SignaturePanel.test.tsx` gains a case.
- [ ] Font: `public/fonts/signing/Allura-Regular.ttf` and `OFL.txt` (downloaded from the sources in A.1 c, checksum recorded in the PR; the download is named in the owner's approval), `src/lib/signing/uploads/font.ts` (`readSignatureFont(): Promise<Uint8Array>` via `fs`, cached), the `next.config.mjs` tracing entry (A.6), `tests/guards/signing-font-tracing.test.ts`, and an `@font-face` in `src/app/globals.css` under the name `Signing Script`.
- [ ] `src/lib/signing/uploads/record-types.ts`: the `UploadedDocumentRecord` type (draft summary, `SigningDocumentSummary`, fields with values, event list, version history), published first so streams D and E code to it.
- [ ] Done when the full suite is green in both zones and the commit is on the branch.

### D.1 Stream A: stamping and the three builds (server)

- [ ] `src/lib/signing/uploads/pdf-stamp.ts`: `stampFields(input: { pdf: Buffer; pages: PageGeometry[]; stamps: Stamp[] }): Promise<Buffer>` where `Stamp` is `{ field: PlacedField; value: StampValue }` and `StampValue` is `{ kind: 'text'; text: string } | { kind: 'tick'; ticked: boolean } | { kind: 'typed_signature'; name: string } | { kind: 'image'; png: Buffer }`. Uses `fractionToPdfRect`; text shrinks to fit (minimum 6 pt, then clipped with an ellipsis, never overflowing), one line for names and dates, wrapped for registered address, Helvetica for printed values, the signature font for typed signatures; images scaled to fit keeping their shape and centred; ticks drawn as vector lines (no font glyph risk); every draw uses `rotate: degrees(rotate)`. Registers `@pdf-lib/fontkit` once.
- [ ] `src/lib/signing/uploads/owner-signed.ts`: `buildOwnerSignedPdf({ original, pages, fields, owner, signedAt, signatureImage }): Promise<Buffer>` (stamps the owner's signature, full name, date from `formatUploadSignedDate`, text and tick fields) and `buildOwnerPreview(...)` for the preview route.
- [ ] `src/lib/signing/uploads/final-build.ts`: `buildUploadedFinalPdf({ admin, document, parties, source }): Promise<Buffer>`: reads `signing_fields` for the document and stamps each outside signer's stored value onto `source` (the owner-signed copy already holds the owner's stamps); checks each image-style party's stored image against `signature_image_sha256` (a mismatch stops with a `SigningError('fingerprint_mismatch')` and an alert, never a stamp); then appends the record page (stream F's `renderUploadedCertificateHtml` through the existing `generatePDFFromHTML` and `appendCertificate`). The build starts from `source`, never from the original upload.
- Tests (`// @vitest-environment node`, fixtures built with `pdf-lib`): `pdf-stamp.test.ts` (each value type lands inside its box on an unrotated page, a rotated 90 page, a 270 page, a landscape page, a non-zero crop origin and a Letter page; verify by rendering the page with the `pdfjs-dist` legacy build in node and sampling pixel bounds, choosing the method in the first hour and keeping it; long text shrinks and never leaves the box; a straight apostrophe replaces a curly one; `O'Brien`, an accented name and a tilde name draw without the font throwing), `owner-signed.test.ts`, `final-build.test.ts` (two signers: both values in the right boxes; image fingerprint mismatch refuses; an empty optional field stays blank; a second run on the same input gives the same bytes except the record page timestamp).
- [ ] `scripts/testing/signing-uploads-render-check.ts`: builds the three PDFs for a fixture and writes them to the scratchpad so a person opens and looks at them (a test of the code is not a look at the page).
- Done when the tests pass and the three PDFs have been opened and looked at (section F).

### D.2 Stream B: owner sign-off and Send (server)

- [ ] `src/lib/signing/uploads/owner-signoff.ts`: `signOffDraft(...)` validates (`checkDraftFields`, a saved image exists if he has a signature field, typed name acceptable, `agreedText` equals `uploadedOwnerAgreementText(title)`), computes `originalSha256` and `fieldsSha256`, and writes the owner's text and tick values plus `owner_signed_at` and `owner_signature` in one update with `.eq('updated_at', expected)`.
- [ ] `src/lib/signing/uploads/send.ts`: `sendUploadedDocument({ draftId, expectedUpdatedAt, user, evidence })` doing steps 1 to 10 of A.8, every write result read or through `settleWrite`, every failure after step 4 voiding the new document with a reason and raising `alertSigningFault`, nothing reporting success that was not written. It calls `signing_record_upload_signature` for the owner with `p_method: 'sender'` and the evidence stored at sign-off.
- [ ] `src/app/actions/signing-upload-send.ts` (B.5) and `src/app/api/signing/uploads/[draftId]/preview/route.ts`.
- [ ] `src/lib/signing/uploads/ownership.ts`: copies the saved signature image bytes to the document's `signatures/{ownerPartyId}.png` and records the fingerprint.
- Tests: `send.test.ts` (calls happen in the A.8 order; the owner party is inserted with the signers before the owner signs, so status is `part_signed` and never `completed`; a sign-off made against an older file or fields is refused as `signoff_stale`; a missing signature field is refused; an owner date mismatch voids and refuses; a failure at each of upload, document insert, parties insert, fields insert, owner RPC and draft link voids the document, leaves the draft editable and unlinked, shows the user an error and raises the alert; two sends at once create one document because the draft link is conditional; each signer email failure is reported in `deliveries` and does not void), `owner-signoff.test.ts` (typed name and wording checks; one update; a changed field after sign-off clears it, tested against the real trigger in the Postgres harness), `signing-upload-send.test.ts` (non-super-admin refused; stale refused).
- Done when the tests pass in both zones and the Postgres harness case for sign-off clearing passes in `npm run test:pg`.

### D.3 Stream C: the signer's API (server)

- [ ] `src/lib/signing/uploads/signer-fields.ts`: `listSignerFields(context)` (own party only), `saveSignerField(context, fieldId, value)` (validates type, ownership and length; writes `value` and `filled_at`; writes `field_saved`; a refused database update surfaces as an error, never success).
- [ ] `src/lib/signing/uploads/sign.ts`: `completeUploadedSigning({ context, body, evidence })` re-checks state `ready`, document served (`document_viewed_at`), agreement text equals `uploadedSignerAgreementText(title)`, link not replaced (as `signSigningParty` does); writes the final `values` for the party's own text and tick fields; for a staged image reads `signatures/{partyId}.png`, hashes it and passes path and hash to `signing_record_upload_signature` with the evidence; finalises when the function reports `completed` (same try and alert as `signSigningParty`). Refuses an unknown `fieldId` and any field of another party.
- [ ] Routes: `src/app/api/sign/[token]/fields/route.ts` (GET), `fields/[fieldId]/route.ts` (PUT), `signature-image/route.ts` (POST), `complete/route.ts` (POST), each on `openPublicSigningRequest` with the scopes in A.8.
- [ ] `src/app/api/sign/[token]/sign/route.ts`: one early return refusing `uploaded_document` (`409 REFUSED`, "This document is signed on its own page"); tested.
- Tests (`tests/api/signing/uploaded-*.test.ts`): a signer cannot read or write another signer's field with their own link (the field's value untouched); each refusal in the spec (required field empty, signature unfilled, never served, expired link, voided document, field of another party); a wrong-type image, an oversize image and a text file named `.png` are refused; a failing storage write and a failing database write each return a visible error and an alert and record nothing as signed; the throttle returns 429 after the limit; two outside signers give `part_signed` after the first and `completed` after the second; a second POST to `complete` after signing returns the existing refusal; each RPC reason maps to its plain message.
- Done when the tests pass in both zones.

### D.4 Stream D: the signer's page (client UI) and the page seam

- [ ] `src/app/sign/[token]/page.tsx` (edited by this stream only): when `context.document.kind === 'uploaded_document'` and the state is not blocked, render the new view in `GuestShell` or `StandaloneShell` by brand; otherwise unchanged. Uses `buildUploadedSigningModel`.
- [ ] `src/lib/signing/uploads/signer-model.ts`: `buildUploadedSigningModel(...)` returns a serialisable model: brand, title, senderName, message, recipientName, expiry date, party flags (`signingForCompany`, `companyName`), endpoints (`document`, `fields`, `field(id)`, `signatureImage`, `complete`, `decline`), `agreedText`, `phase`, blocked message. Pure, tested.
- [ ] `src/components/features/signing/uploaded/useUploadedSigning.ts` ('use client'): loads bytes once (`usePdfBytes`, which marks the document served), loads own fields, keeps values with debounced `PUT`s (a failed save is shown and the value stays on screen; the final `complete` carries every value anyway), a "n things to complete" count that ignores the date field, `next()` scrolling to the next incomplete field, the signature choice (`typed`, `upload`, `draw`, one choice for all that person's signature fields), staged image upload (`POST signature-image`) with the returned fingerprint, the final panel state, and the POST to `complete`. Sign stays disabled until the document has been served, every required field is complete and every signature field has a choice and, for an image or drawing, a staged image.
- [ ] `src/components/features/signing/uploaded/SignaturePad.tsx` ('use client'): canvas drawing surface with pointer events (finger and mouse), `touch-action: none`, clear and undo, exports a trimmed transparent PNG data URL, no dependency (about 80 lines; a new dependency needs approval).
- [ ] `TypedSignaturePreview.tsx`: the typed name in the `Signing Script` font, the same font that is stamped.
- [ ] `UploadedSigningFlow.tsx` (brand-neutral body: viewer with `PdfPagesLazy`, the signer's own field boxes as buttons, progress bar, chooser, final panel, decline) plus two chrome wrappers: `src/components/features/signing/SigningUploadedStaffView.tsx` (DS `Card`, `Button`, `Input`, `Checkbox`, `Alert`) and `src/components/features/guest/signing/SigningUploadedGuestView.tsx` (Guest* components only; UI rule 7). The neutral body takes its controls from a `chrome` prop object (`{ Button, Input, Checkbox, Alert, Card }`) so it holds no brand classes.
- [ ] Mobile: the bar is sticky at the bottom, the page column fits 320 px, the signer's own field boxes have a 44 px minimum touch target (`min-h-touch`).
- Tests (`tests/components/signing/uploaded/`): `useUploadedSigning.test.ts` (count ignores the date field; Next walks fields in page order; Sign disabled until each condition; a failing field save is visible and the value is kept; a failing `complete` shows the server's message and does not show "signed"), `SignaturePad.test.tsx` (pointer events draw, clear, an empty export is refused), `SigningUploadedViews.test.tsx` (a private individual sees neither job title nor the authority tick; a company signer sees both and the company name; the Anchor view carries no Orange Jelly name or logo and the reverse), `signer-model.test.ts`.
- Done when the tests pass in both zones, the page contract guard's treatment of guest files has been checked (if it objects to the neutral flow's DS imports, the flow receives them through `chrome`), and a phone-sized walk-through is done (section F).

### D.5 Stream E: owner steps 4 and 5, the record view and management

- [ ] `wizard/SignPartStep.tsx` (step 4): highlights the owner's fields one at a time with Next, drops his saved image into each signature field on the viewer (an `img` overlay from `getMySavedSignature().previewUrl`), a text input or tick for each of his text and tick fields, typed full name, the agreement tick with `uploadedOwnerAgreementText`, `Sign Your Part` calling `signOwnerPart`. With no saved image it offers upload inline (`saveMySignatureImage`) and says the image is kept for next time. Shows "your sign-off was cleared because you changed X" when `ownerSignature` is null after a change.
- [ ] `wizard/ReviewStep.tsx` (step 5): the preview (`PdfPagesLazy` of `/api/signing/uploads/{id}/preview` with the signers' empty fields outlined), the people and their fields as a summary, the optional personal message (`Textarea`, 1000 characters) saved through `updateDraftDetails`, a `Send` button with `ConfirmDialog` naming the recipients and saying the document and people are frozen once sent, and the per-person delivery result after sending (reuses `src/components/features/signing/delivery-outcome.ts`).
- [ ] `wizard/UploadWizard.tsx` (edited by this stream): enables steps 4 and 5.
- [ ] `src/components/features/signing/uploaded/UploadedDocumentRecord.tsx` ('use client'): status `Badge` (from `uploadedDocumentStatus`), people with status and how and when they signed, fields and values, the event trail, downloads (signed copy through `/api/signing/documents/{id}/pdf`, the original upload through a staff route), `Remind` per outstanding person (`sendUploadedReminder`), `Withdraw` (`ConfirmDialog`, a reason `Textarea`, danger), `Send a New Version`. Built from existing `SignaturePanel` pieces where they fit, not a copy.
- [ ] `src/app/(authenticated)/documents-to-sign/[id]/page.tsx` (edited): the sent branch renders the record view with `getUploadedDocumentRecord`.
- [ ] `src/lib/signing/uploads/manage.ts` and `src/app/actions/signing-upload-manage.ts` (B.5): `withdrawUploadedDocument` calls `voidSigningDocument`, then emails the people who had signed (stream F's `buildUploadedWithdrawnEmail`), recording `sent` events with `what: 'withdrawn_notice'`; `startNewVersion` creates a draft in the same series (recipients and fields copied, no sign-off, file kept until replaced).
- Tests: `SignPartStep.test.tsx` (his image appears in each signature field; a missing image offers upload; a required text field blocks Sign; a failed action shows the error), `ReviewStep.test.tsx` (Send needs the confirm; a refused send shows the reason; delivery failures are listed), `UploadedDocumentRecord.test.tsx` (every button hidden or disabled when the status makes it meaningless), `manage.test.ts` (withdraw emails only the people who had signed; a new version carries no sign-off; the old version is superseded when the new one is signed, through `finaliseSigningDocument` with mocks), `signing-upload-manage.test.ts` (non-super-admin refused).
- Done when the tests pass in both zones and a local end-to-end walk reaches Completed (section F).

### D.6 Stream F: emails, copies, the copy link, reminders, expiry (server)

- [ ] `src/lib/signing/uploads/emails.ts`: pure builders `buildUploadedRequestEmail`, `buildUploadedReminderEmail` (wraps the generic one with title and sender), `buildUploadedCompletedEmail` (signer copy, attached or with a link), `buildUploadedOwnerCopyEmail`, `buildUploadedWithdrawnEmail`. Brand: `staff` uses the Orange Jelly name and `STAFF` palette; `guest` uses `COMPANY_DETAILS.tradingName`, `GUEST` palette and the venue contact line, matching `voiceFor` in `src/lib/signing/emails.ts` (export `voiceFor` and `layout` from that file in this stream, the only edit to it). No brand text of the other business may appear in either.
- [ ] `src/lib/signing/uploads/copies.ts`: `sendUploadedCopies({ admin, document })`: finished PDF to every outside signer and to the owner (address looked up from `created_by` through the auth admin API; a lookup failure is loud, as in `notifySender`), attached when the file is within `ATTACH_LIMIT_BYTES[resolveEmailProvider(routing.provider)]`, otherwise with the copy link (A.7) and a sentence saying so; same `sent` event marks and retry classes (`soon`, `always`, `never`) as `sendCompletedCopies`; the old sender notice is not sent for this kind (the owner copy replaces it) and is marked so it is never sent later.
- [ ] `src/lib/signing/uploads/copy-link.ts`: `signCopyLink(partyId)` and `verifyCopyLink(token)` (A.7), and `src/app/api/signing/copy/[token]/route.ts`.
- [ ] `src/lib/signing/uploads/certificate.ts`: `renderUploadedCertificateHtml(...)`, the record page for this kind in the document's brand. Per person: name on our records, typed name, signature style and image fingerprint, company, job title and authority tick when for a company, each field label with the value given and the time saved, the agreed wording, time, how, link sent to, document opened, address, approximate location, device. For the document: reference, version, sent, completed, and the fingerprints of the original upload and the owner-signed copy (the finished PDF cannot contain its own fingerprint; it is stored on the document and the `finalised` event). Reuses `formatSigningInstant`, `describeDevice`, `describeLocation`, `escapeHtml`.
- Tests: `emails.test.ts` (each template rendered with fixture data, failing on `undefined`, `Invalid Date`, `NaN`, an empty title or an empty link; Anchor variants contain no "Orange Jelly" and the reverse, including logo and colours), `copies.test.ts` (attached under the limit; link over the limit; Graph 3 MB and Resend 10 MB chosen by the provider helper; owner copy sent with the file; a refused email is classed `soon`; an uncertain outcome is marked and never re-sent; a failed owner address lookup raises an alert and still sends the signers' copies), `copy-link.test.ts` (valid, expired, tampered, wrong party, not yet signed), `certificate.test.ts` (private and company signers; no `undefined`; Anchor and Orange Jelly variants), a route test for the copy link (throttle, streamed, 404 text).
- Reminders, expiry, decline: no code change in `reminders.ts`; a test in `tests/lib/signing/reminders.test.ts` proves a part-signed uploaded document reminds only outstanding people, expires after 30 days with the staff notice, and that a decline voids the others' links (existing behaviour).
- Done when the tests pass in both zones and every template has been rendered and looked at (section F).

### D.7 Release 2 close-out (one agent, after the streams)

- [ ] `npm run mcp:manifest`; review the classing of `signOwnerPart` (write), `sendUploadedDocument` (write, sends email), `getUploadedDocumentRecord` (read), `withdrawUploadedDocument`, `startNewVersion`, `sendUploadedReminder` (writes); `docs/agent-mcp.md` notes that sending needs Peter's explicit yes.
- [ ] `docs/standards/UI_UX.md` status rows for any new map; guard baselines; `package-lock.json` consistent (`npm ci` in a clean checkout).
- [ ] `CLAUDE.md` signing rule: add the signature image exception and the secure copy link derived from `CRON_SECRET`.
- [ ] The fifteen existing kinds still pass all signing tests unchanged (`npx vitest run tests/lib/signing tests/actions tests/api/signing tests/components/signing`).
- [ ] Run section F.

## E. Release 3: the OJ Projects client link

Result: uploaded contracts show on the client. No migration (`vendor_id` exists). Two streams at the same time, then close-out.

- [ ] Stream A (server): `src/app/actions/signing-upload-client.ts` (B.5) and `src/lib/signing/uploads/client-link.ts` (`listForVendor(vendorId)`, `contactsForVendor(vendorId)` reading `invoice_vendor_contacts` with explicit columns, `.limit(200)`). Both require super admin; for anyone else the panel shows nothing, so `listUploadedDocumentsForClient` returns `code: 'forbidden'` and the panel hides itself. Tests: super admin only; a client with no documents; newest first; contacts without an email excluded.
- [ ] Stream B (UI): `src/components/features/signing/uploaded/UploadedDocumentsPanel.tsx` (`Card` with the list and an `Open` link to `/documents-to-sign/{draftId}`, hidden for a non-super-admin); `wizard/ClientPicker.tsx` (a `Select` of active `invoice_vendors`, saved through `updateDraftDetails({ vendorId })`); edit `UploadStep.tsx` (mount the picker); edit `SignersStep.tsx` (when a client is linked, offer its contacts through `getClientContactsForSigning`, filling name and email and setting `contactId`); one mount line in `src/app/(authenticated)/oj-projects/clients/_components/ClientsClient.tsx` beside `ClientAgreementPanel` (around line 1033). Confirm first that this file is the one `oj-projects/clients/page.tsx` imports, since dead duplicate `*Client.tsx` files exist. Tests: `UploadedDocumentsPanel.test.tsx`, picker and contact tests, a render test of the drawer with the panel absent for a non-super-admin.
- [ ] Close-out: `npm run mcp:manifest`; section F.

## F. Verification each release must pass before it ships

Run in `/Users/peterpitcher/Cursor/OJ-AMS-documents-to-sign`, in this order:

- [ ] `nvm use` (Node 20 from `.nvmrc`).
- [ ] `npm run lint` (zero warnings).
- [ ] `npx tsc --noEmit`.
- [ ] `npm run typecheck:tests`.
- [ ] `npm test` (Europe/London) and `npm run test:utc`, both green. The Date signed case is checked just after midnight UTC in summer.
- [ ] `npm run test:pg` (the signing harness `scripts/testing/document-signing-postgres.py`, extended for the new tables and function).
- [ ] `npx tsx scripts/security/assert-anon-surface.ts` after the migrations are applied.
- [ ] `npm run mcp:manifest`, then `git status` shows no uncommitted change in `src/lib/mcp/generated/`.
- [ ] Uncached build: `rm -rf .next *.tsbuildinfo; NODE_OPTIONS=--max-old-space-size=8192 npm run build > build.log 2>&1; echo $?` (the exit code is captured before any pipe). It needs the CI environment variables (memory note on worktree builds).
- [ ] Preview deployment checked with `deploy-verify` (exact commit, Ready). On the preview:

Release 1 manual checks:
- [ ] Upload a real 19 MB PDF through the browser. It reaches storage, confirm accepts it and pages render. This proves the Supabase global limit and that no 4.5 MB limit is in the path.
- [ ] A 21 MB file, a renamed text file, a password protected PDF and a 101 page PDF are each refused with their own message.
- [ ] A rotated page, a landscape page and a scanned PDF render and accept fields; a PDF with non-embedded Helvetica shows text (standard fonts are served).
- [ ] On a production build (`next start`) the browser console shows no CSP violation, including the pdf.js worker, and `/pdfjs/` assets load.
- [ ] A non-super-admin cannot see the nav entry, is redirected from every URL and is refused by every action.
- [ ] `/documents-to-sign/settings`: upload, replace and remove a signature image.
- [ ] 390 px wide: the list and steps 1 and 2 are usable; step 3 shows the larger-screen message.

Release 2 manual checks (real email to the owner's own addresses only, after he approves a test send):
- [ ] The full walk from section 9 of the spec: upload, link a signer, place fields on a four page PDF, sign the owner's part, send, open the email, sign on a phone with each of the three signature styles (three test documents), receive the finished PDF, and open the finished PDF and look at it: every value inside its box, the owner's signature and date on it, the record page last. Repeat for a rotated page and an Anchor-brand document (Anchor name, colours and mark, no Orange Jelly).
- [ ] Two outside signers: `Partly signed` after the first and `Completed` after the second.
- [ ] A 19 MB finished PDF is served to the signer and to staff (streamed) and the email carries the secure link instead of an attachment.
- [ ] Refusals in the browser: Sign disabled until the document is served; a required field blocks; a second tab on another signer's link cannot read the first signer's fields.
- [ ] Withdraw, decline, expire (a test document's `expires_at` set in the past, a data change that needs the owner's approval), remind (a new link replaces the old), send a new version (the old one is `Replaced` once the new one is signed).
- [ ] Finishing time for the largest file stays inside `maxDuration` (duration noted in the PR).
- [ ] A failing email (suppressed test address) shows the existing "Cannot email the signer" path and an alert.

Release 3 manual checks: link a draft to a client, pick a contact as a signer, see the document in the client's drawer, and see nothing there as a non-super-admin.

After merge and deploy: `deploy-verify` on production (exact commit, deployment id), then the section's list loads for the owner. Branch and worktree are removed with the `cleanup` skill. Migrations: both are applied once, before the Release 1 merge.

## G. Risks and traps the builders must be told

- [ ] Dead duplicate `*Client.tsx` files: before editing or testing `ClientsClient.tsx` or any signing view, confirm which file the route's `page.tsx` imports, and grep for the component name first.
- [ ] A `'use client'` file must not import `@/lib/signing/service` or any server module (they pull in puppeteer, `pdf-lib`, the admin client and `crypto`). Use `import type`. `tests/guards/signing-uploads.test.ts` fails on it.
- [ ] `no-console` is an error (only `warn` and `error` allowed).
- [ ] No `.limit()` above 1000 (`tests/guards/row-cap.test.ts`). Lists are capped at 100 and say "showing the most recent 100".
- [ ] Every write reads its result or goes through `settleWrite` (`tests/guards/discarded-write-errors.test.ts`). A write with `.or()` and `.select()` must return the columns the `.or()` names (`mutation-or-filter-returning`).
- [ ] Every new page folder has a `loading.tsx`. One `PageLayout` per page, `backButton` below the top level, Title Case on staff screens, `New Document` not "Add" or "Create", `FormFooter` on forms, `ConfirmDialog` for deletes and withdraw, `Empty` states worded by cause (`docs/standards/UI_UX.md`).
- [ ] Design tokens only, never a hardcoded colour, never a class name built at runtime (`bg-${colour}-500`): the signer colours are a map of whole class strings. Register any new token name in `cn()` (`extendTailwindMerge` in `src/lib/utils.ts`) or tailwind-merge drops it. Icon-only buttons and switches need accessible names (`control-names` guard).
- [ ] Public write paths fail closed: a signer's field save, image upload, signature and decline each return a visible error on any failure, raise `reportCronFailure`, and are tested with an injected failing dependency. Nothing reports "signed" that was not written.
- [ ] Rate limits on every public signing endpoint (A.8). The document route counts each fetch as "served": fetch the bytes once per page load, never on a re-render or a retry loop.
- [ ] `viewSigningDocument` sets `document_viewed_at` when bytes are served, so the signer page must not fetch the document until it is shown to the signer, and must not prefetch it for link previews.
- [ ] The existing signing page opens the PDF in a new tab and unlocks the form on a click of the link (`onDocumentLinkClick`). The new view replaces that for this kind; the other kinds keep it.
- [ ] Signature images are re-encoded with `sharp`, never stored as received. A file is judged by its bytes, not its name or the browser's type.
- [ ] A signature image stored for a pending party can be replaced until they sign; after signing it is fixed. The upload route refuses once the party is not pending, and finishing checks the stored image against the fingerprint recorded by the database function before stamping.
- [ ] `signing_record_signature` is not changed and fifteen live kinds depend on it. Never route a signature for another kind through the new function (it refuses `wrong_kind`).
- [ ] `signing_fields` rows cannot be deleted and only `value` and `filled_at` can change, and only while the person is pending and the document is open (trigger). Do not write code that tries to repair a field after signing.
- [ ] The draft's `fields` column is part of what the owner signed off: any change clears his sign-off by trigger. Never save fields and sign-off in two updates.
- [ ] Dates: use `dateUtils` and the fixed month table in `dates.ts`; never `toLocale*` without a zone, never `getDay` or `getHours`. `Sept` against `Sep` is a real difference between `en-GB` in V8 and Postgres.
- [ ] Server tests that touch `pdf-lib` or `sharp` need `// @vitest-environment node` (the default is jsdom). Both zones must pass.
- [ ] pdf.js does not run in jsdom: mock `react-pdf` in component tests and prove rendering manually.
- [ ] react-pdf detaches the `ArrayBuffer` it is given: always pass a copy.
- [ ] A rotated page or a crop box is the usual source of stamping bugs: every stamping test has a rotated case and a non-zero crop origin.
- [ ] The finished PDF is built from the owner-signed copy `document.pdf` (the fingerprinted `source_sha256`), never from the original upload.
- [ ] Do not set a per-bucket size limit on `signed-documents`; do not raise `bodySizeLimit`; do not send a PDF through a server action.
- [ ] Sender identity for Orange Jelly comes from `invoiceEmailRouting()` (`src/lib/email/invoice-sender.ts`); the Anchor sends with the venue defaults. Staff notice emails (`buildSigningStaffNoticeEmail`) are always Orange Jelly because they go to the owner.
- [ ] Email only. No SMS anywhere in this feature. Respect `SUSPEND_ALL_EMAIL` and `SUSPEND_ALL_COMMS`; never bypass them to get a test through, and do not run any send locally (treat every local run as production-capable).
- [ ] Signature images, job titles and company details are new stored personal data, kept seven years with the signing record. The owner's approval of the build names this.
- [ ] Parallel agents: one writer per file. Each agent runs `git diff --stat` after finishing and reverts any file it did not mean to touch. The manager commits, one stream at a time, naming files explicitly (no `git add -A`).
