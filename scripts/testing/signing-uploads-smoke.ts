/**
 * Smoke test for the uploaded-document engine: create a draft, store a fixture PDF, confirm it,
 * read it back, delete the draft. Dry run by default (prints what it would do). It writes only
 * when RUN_SIGNING_UPLOADS_SMOKE=true, and must never be pointed at production: use a local or
 * preview project. Run with `npx tsx scripts/testing/signing-uploads-smoke.ts`.
 */
import { PDFDocument } from 'pdf-lib'
import { assertScriptMutationAllowed } from '@/lib/script-mutation-safety'

async function main(): Promise<void> {
  const mutate = process.env.RUN_SIGNING_UPLOADS_SMOKE === 'true'
  if (!mutate) {
    console.warn('Dry run. Would: create a draft, upload a one page PDF, confirm it, read it back, delete the draft.')
    console.warn('Set RUN_SIGNING_UPLOADS_SMOKE=true against a LOCAL or PREVIEW project to run it.')
    return
  }
  assertScriptMutationAllowed({ scriptName: 'signing-uploads-smoke', envVar: 'RUN_SIGNING_UPLOADS_SMOKE' })

  const { createDraft, confirmFileUpload, getDraft, deleteDraft, requestFileUpload } = await import('@/lib/signing/uploads/drafts')
  const { writeObject, uploadedPdfPath } = await import('@/lib/signing/uploads/storage')

  const doc = await PDFDocument.create()
  doc.addPage()
  const bytes = Buffer.from(await doc.save())

  const created = await createDraft({ title: 'Smoke test', brand: 'staff', createdBy: null })
  if (!created.ok) throw new Error(`create failed: ${created.message}`)
  const draftId = created.data.id
  try {
    const requested = await requestFileUpload({ draftId, fileName: 'smoke.pdf', fileSize: bytes.length })
    if (!requested.ok) throw new Error(`request failed: ${requested.message}`)
    // The browser would use the signed token; the script writes the object directly.
    const stored = await writeObject(uploadedPdfPath(draftId, requested.data.uploadId), bytes, { contentType: 'application/pdf' })
    if (!stored.ok) throw new Error('store failed')
    const confirmed = await confirmFileUpload({ draftId, uploadId: requested.data.uploadId })
    if (!confirmed.ok) throw new Error(`confirm failed: ${confirmed.message}`)
    const read = await getDraft(draftId)
    if (!read.ok || read.data.pageCount !== 1) throw new Error('read back failed')
    console.warn('Smoke test passed.')
  } finally {
    const removed = await deleteDraft(draftId)
    if (!removed.ok) console.error('Could not delete the smoke draft', draftId, removed.message)
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
