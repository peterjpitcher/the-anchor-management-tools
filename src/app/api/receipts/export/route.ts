import { NextRequest, NextResponse } from 'next/server'
import archiver, { type ArchiverError } from 'archiver'
import { PassThrough, Readable } from 'stream'
import { logAuditEvent } from '@/app/actions/audit'
import { checkUserPermission } from '@/app/actions/rbac'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { createClient } from '@/lib/supabase/server'
import { receiptQuarterExportSchema } from '@/lib/validation'
import { appendOjProjectInvoices, loadOjProjectInvoicesPaidInQuarter } from '@/lib/receipts/export/oj-project-invoices'
import {
  buildQuarterMileageFiles,
  buildExpensesCsv,
  buildMgdCsv,
  appendExpenseImages,
  appendClaimSummaryPdf,
} from '@/lib/receipts/export'
import {
  buildExportManifest,
  buildManifestCsv,
  buildMissingFilesText,
  buildReceiptsSummaryCsv,
  manifestFingerprint,
  type ExportPayment,
  type MissingFile,
} from '@/lib/receipts/export/manifest'

export const runtime = 'nodejs'
export const maxDuration = 300

const RECEIPT_BUCKET = 'receipts'
const DOWNLOAD_CONCURRENCY = 4

type AdminClient = ReturnType<typeof createAdminClient>
type QuarterRange = { startDate: string; endDate: string }

/**
 * The quarter's payments with their files, read in pages on a unique order. One request returns
 * at most 1,000 rows and says nothing when it stops there, so the unpaged read this replaces
 * would have shipped a short pack for a busy quarter.
 */
async function loadQuarterPayments(supabase: AdminClient, range: QuarterRange): Promise<ExportPayment[]> {
  return fetchAllRows<ExportPayment>(
    (from, to) =>
      supabase
        .from('receipt_transactions')
        .select('*, receipt_files(*)')
        .gte('transaction_date', range.startDate)
        .lte('transaction_date', range.endDate)
        .order('transaction_date', { ascending: false })
        .order('details', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    { label: 'receipt transactions for export' }
  )
}

/** The ids of the quarter's payments and files, read again to see that nothing moved. */
async function loadQuarterFingerprint(supabase: AdminClient, range: QuarterRange): Promise<string> {
  const rows = await fetchAllRows<{ id: string; receipt_files: Array<{ id: string }> | null }>(
    (from, to) =>
      supabase
        .from('receipt_transactions')
        .select('id, receipt_files(id)')
        .gte('transaction_date', range.startDate)
        .lte('transaction_date', range.endDate)
        .order('id', { ascending: true })
        .range(from, to),
    { label: 'receipt transactions for the export re-check' }
  )
  return manifestFingerprint(rows)
}

export async function GET(request: NextRequest) {
  try {
    const canExport = await checkUserPermission('receipts', 'export')
    if (!canExport) {
      return NextResponse.json({ error: 'Permission denied' }, { status: 403 })
    }

    const url = new URL(request.url)
    const year = Number(url.searchParams.get('year'))
    const quarter = Number(url.searchParams.get('quarter'))

    const parsed = receiptQuarterExportSchema.safeParse({ year, quarter })
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid export parameters'
      return NextResponse.json({ error: message }, { status: 400 })
    }

    const period = { year: parsed.data.year, quarter: parsed.data.quarter }
    const range = deriveQuarterRange(period.year, period.quarter)
    const { startDate, endDate } = range

    // Super admins also get the expenses and MGD CSVs, expense receipt images and the claim
    // summary PDF. The mileage files follow mileage.view instead (spec 6.4).
    const [actor, canViewOjProjects, canViewMileage] = await Promise.all([
      loadExportActor(),
      checkUserPermission('oj_projects', 'view'),
      checkUserPermission('mileage', 'view'),
    ])
    const isSuperAdmin = actor.isSuperAdmin

    const supabase = createAdminClient()

    // The manifest: everything this pack will ship, read once. The summary and the files are
    // both built from it, so they cannot disagree.
    let payments: ExportPayment[]
    try {
      payments = await loadQuarterPayments(supabase, range)
    } catch (error) {
      console.error('Failed to fetch receipt transactions for export:', error)
      return NextResponse.json({ error: 'Failed to load transactions for export.' }, { status: 500 })
    }
    const manifest = buildExportManifest(payments)

    // Mileage files come from one dataset call, before any receipt downloads. A failure throws, so
    // the whole pack fails rather than leaving mileage out (spec 6.4).
    const mileageFiles = canViewMileage
      ? await buildQuarterMileageFiles(supabase, period.year, period.quarter as 1 | 2 | 3 | 4)
      : null

    const ojProjectInvoices = canViewOjProjects
      ? await loadOjProjectInvoicesPaidInQuarter(supabase, startDate, endDate)
      : []

    // Super admins also get the expenses and MGD CSVs. They are read now, before any byte is
    // sent, so a failure can still be answered with an error rather than a broken pack.
    const q = period.quarter as 1 | 2 | 3 | 4
    const y = period.year
    const [expensesResult, mgdResult] = isSuperAdmin
      ? await Promise.all([buildExpensesCsv(supabase, startDate, endDate, y, q), buildMgdCsv(supabase, y, q)])
      : [null, null]

    // Which of the manifest's files are really in storage, listed before streaming starts, so the
    // missing count can go in a response header. A file that fails to download later is still
    // named in MISSING_FILES.txt inside the pack.
    const missing: MissingFile[] = []
    const storedPaths = await listStoredReceiptPaths(supabase, manifest.files.map((file) => file.storagePath))
    const filesToDownload = storedPaths
      ? manifest.files.filter((file) => {
          if (storedPaths.has(file.storagePath)) return true
          missing.push({ file, reason: 'The file is not in storage.' })
          return false
        })
      : manifest.files
    const missingBeforeStreaming = missing.length

    // Still the quarter that was read at the start? Checked before anything is sent: once the pack
    // starts streaming, a refusal can no longer be returned.
    let fingerprintNow: string
    try {
      fingerprintNow = await loadQuarterFingerprint(supabase, range)
    } catch (error) {
      console.error('Failed to re-check the quarter before building the export:', error)
      return NextResponse.json({ error: 'Failed to load transactions for export.' }, { status: 500 })
    }
    if (fingerprintNow !== manifestFingerprint(payments)) {
      return NextResponse.json(
        { error: 'The quarter changed while the pack was being built. Please try again.' },
        { status: 409 }
      )
    }

    // The pack is streamed to the browser as it is built: a whole quarter held in memory and sent
    // as one response broke past Vercel's 4.5 MB response limit.
    const archive = archiver('zip', { zlib: { level: 1 } })
    const passthrough = new PassThrough()

    archive.on('warning', (warning) => {
      const archiverWarning = warning as ArchiverError
      if (archiverWarning?.code === 'ENOENT') {
        console.warn('Archiver warning:', warning)
        return
      }
      console.error('Archiver warning (non-ENOENT):', warning)
    })
    const archiveFailed = new Promise<never>((_, reject) => {
      archive.on('error', (error) => {
        console.error('Receipts export archive error:', error)
        reject(error)
      })
    })
    archiveFailed.catch(() => {})
    const archiveEnded = new Promise<void>((resolve) => archive.on('end', () => resolve()))

    // The passthrough is ended by hand, after the audit entry, so the response stays open until
    // the pack is recorded.
    archive.pipe(passthrough, { end: false })

    const buildPack = async () => {
      // Every file in the manifest is either added to the pack or recorded as missing.
      const downloadTasks = filesToDownload.map((file) => async () => {
        try {
          const download = await supabase.storage.from(RECEIPT_BUCKET).download(file.storagePath)
          if (download.error || !download.data) {
            console.error(`Failed to download receipt ${file.storagePath}:`, download.error)
            missing.push({ file, reason: download.error?.message || 'The file is not in storage.' })
            return
          }
          const buffer = await normaliseToBuffer(download.data)
          if (!buffer.length) {
            missing.push({ file, reason: 'The stored file is empty.' })
            return
          }
          archive.append(buffer, { name: file.zipPath })
        } catch (error) {
          console.error(`Failed to download receipt ${file.storagePath}:`, error)
          missing.push({ file, reason: error instanceof Error ? error.message : 'The file could not be read.' })
        }
      })

      await runWithConcurrency(downloadTasks, DOWNLOAD_CONCURRENCY)

      await appendOjProjectInvoices(archive, ojProjectInvoices, {
        year: period.year,
        quarter: period.quarter,
        startDate,
        endDate,
      })

      if (mileageFiles) {
        archive.append(mileageFiles.csv.content, { name: mileageFiles.csv.name })
        archive.append(mileageFiles.pdf.content, { name: mileageFiles.pdf.name })
      }

      // --- Enhanced bundle for super_admin users ---
      const missingExpenseImages: Array<{ name: string; reason: string }> = []
      if (expensesResult && mgdResult) {
        archive.append(expensesResult.csv, { name: `Expenses_Q${q}_${y}.csv` })
        archive.append(mgdResult.csv, { name: mgdResult.fileName })

        // The same IDs as the CSV, so the CSV and images represent the same snapshot of data.
        const expenseImageCount = await appendExpenseImages(supabase, expensesResult.summary.expenseIds, archive, {
          onMissing: (name, reason) => missingExpenseImages.push({ name, reason }),
        })

        await appendClaimSummaryPdf(archive, {
          year: y,
          quarter: q,
          mileage: mileageFiles?.summary ?? null,
          expenses: expensesResult.summary,
          mgd: mgdResult.summary,
          mgdFileName: mgdResult.fileName,
          hasExpenseImages: expenseImageCount > 0,
          expenseRows: expensesResult.rows,
          mgdRows: mgdResult.rows,
        })
      }

      const now = new Date()
      archive.append(buildReceiptsSummaryCsv(manifest, period, { now, missing }), {
        name: `Receipts_Q${period.quarter}_${period.year}.csv`,
      })
      if (manifest.payments.length > 0) {
        archive.append(buildManifestCsv(manifest, period, { now, missing }), { name: 'MANIFEST.csv' })
      }
      if (missing.length > 0 || missingExpenseImages.length > 0) {
        let text = missing.length > 0 ? buildMissingFilesText(missing, period) : ''
        if (missingExpenseImages.length > 0) {
          text += `${text ? '\n' : ''}Expense receipt images that could not be included:\n`
          text += missingExpenseImages.map((image) => `- ${image.name}\n    why: ${image.reason}`).join('\n')
          text += '\n'
        }
        archive.append(Buffer.from(text, 'utf-8'), { name: 'MISSING_FILES.txt' })
      }

      if (!payments.length && !ojProjectInvoices.length && !isSuperAdmin && !mileageFiles) {
        archive.append(Buffer.from('No transactions found for this quarter.', 'utf-8'), { name: 'README.txt' })
      }

      await Promise.race([Promise.all([archive.finalize(), archiveEnded]), archiveFailed])

      // One entry for the pack: who took it, for which quarter, and what it held.
      try {
        await logAuditEvent({
          user_id: actor.userId ?? undefined,
          user_email: actor.email ?? undefined,
          operation_type: 'export',
          resource_type: 'receipts_quarter_pack',
          resource_id: `${period.year}-Q${period.quarter}`,
          operation_status: 'success',
          additional_info: {
            year: period.year,
            quarter: period.quarter,
            transactions: manifest.payments.length,
            files_listed: manifest.files.length,
            files_included: manifest.files.length - missing.length,
            files_missing: missing.length,
            expense_images_missing: missingExpenseImages.length,
            oj_project_invoices: ojProjectInvoices.length,
            included_mileage: Boolean(mileageFiles),
            included_claim_summary: isSuperAdmin,
            bytes: archive.pointer(),
          },
        })
      } catch (auditError) {
        console.error('Failed to record the receipts export in the audit log:', auditError)
      }
    }

    void buildPack().then(
      () => passthrough.end(),
      (error) => {
        // The headers are gone, so the only way to say the pack failed is to break the download:
        // a pack cut short must not arrive looking whole.
        console.error('Receipts export failed while streaming:', error instanceof Error ? { message: error.message, stack: error.stack } : error)
        archive.abort()
        passthrough.destroy(error instanceof Error ? error : new Error('Receipts export failed'))
      }
    )

    return new NextResponse(Readable.toWeb(passthrough) as unknown as ReadableStream<Uint8Array>, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="receipts_q${period.quarter}_${period.year}.zip"`,
        'Cache-Control': 'no-store',
        // Files known to be missing before streaming started. A download that fails later is
        // still listed in MISSING_FILES.txt in the pack.
        'X-Receipts-Missing-Files': String(missingBeforeStreaming),
      },
    })
  } catch (err) {
    console.error('Receipts export failed:', err instanceof Error ? { message: err.message, stack: err.stack, name: err.name } : err)
    return NextResponse.json({ error: 'Failed to generate receipts export.' }, { status: 500 })
  }
}

const STORAGE_LIST_PAGE = 1000

/**
 * The paths among `wanted` that are in the receipts bucket, listed folder by folder. Null when the
 * listing fails: the downloads then find out for themselves.
 */
async function listStoredReceiptPaths(supabase: AdminClient, wanted: string[]): Promise<Set<string> | null> {
  if (!wanted.length) return new Set()
  const folders = new Set(wanted.map((path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')))
  const bucket = supabase.storage.from(RECEIPT_BUCKET)
  const stored = new Set<string>()
  try {
    for (const folder of folders) {
      for (let offset = 0; ; offset += STORAGE_LIST_PAGE) {
        const { data, error } = await bucket.list(folder, {
          limit: STORAGE_LIST_PAGE,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        })
        if (error) throw new Error(error.message)
        for (const entry of data ?? []) {
          // Folders come back with no id.
          if (entry.id !== null) stored.add(folder ? `${folder}/${entry.name}` : entry.name)
        }
        if (!data || data.length < STORAGE_LIST_PAGE) break
      }
    }
  } catch (error) {
    console.error('Failed to list stored receipts before the export:', error)
    return null
  }
  return stored
}

function deriveQuarterRange(year: number, quarter: number): QuarterRange {
  const startMonth = (quarter - 1) * 3 + 1
  const endMonth = startMonth + 2
  // The last day of the quarter's last month: day zero of the month after it.
  const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate()
  const pad = (value: number) => String(value).padStart(2, '0')

  return {
    startDate: `${year}-${pad(startMonth)}-01`,
    endDate: `${year}-${pad(endMonth)}-${pad(lastDay)}`,
  }
}

async function normaliseToBuffer(data: unknown): Promise<Buffer> {
  if (!data) {
    return Buffer.from('')
  }

  if (Buffer.isBuffer(data)) {
    return data
  }

  if (data instanceof Uint8Array) {
    return Buffer.from(data)
  }

  if (typeof (data as any).arrayBuffer === 'function') {
    const arrayBuffer = await (data as Blob).arrayBuffer()
    return Buffer.from(arrayBuffer)
  }

  return Buffer.from(String(data))
}

async function runWithConcurrency(tasks: Array<() => Promise<void>>, limit: number) {
  if (!tasks.length) return

  const queue = tasks.slice()
  const workerCount = Math.min(limit, queue.length)

  const workers = Array.from({ length: workerCount }, async () => {
    while (queue.length) {
      const task = queue.shift()
      if (!task) return
      await task()
    }
  })

  await Promise.all(workers)
}

/**
 * Who is taking the pack, and whether they are a super admin. The cookie-based client says who
 * the user is; their roles are read with the admin client.
 */
async function loadExportActor(): Promise<{ userId: string | null; email: string | null; isSuperAdmin: boolean }> {
  try {
    const authClient = await createClient()
    const { data: { user } } = await authClient.auth.getUser()
    if (!user) return { userId: null, email: null, isSuperAdmin: false }

    const admin = createAdminClient()
    const { data: roles, error } = await admin
      .from('user_roles')
      .select('roles!inner ( name )')
      .eq('user_id', user.id)

    const isSuperAdmin =
      !error &&
      Boolean(roles) &&
      (roles ?? []).some((r) => (r as unknown as { roles: { name: string } }).roles?.name === 'super_admin')

    return { userId: user.id, email: user.email ?? null, isSuperAdmin }
  } catch {
    return { userId: null, email: null, isSuperAdmin: false }
  }
}
