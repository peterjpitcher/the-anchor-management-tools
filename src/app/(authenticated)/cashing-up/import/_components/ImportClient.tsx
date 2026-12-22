'use client'

import { useMemo, useState, useTransition } from 'react'
import {
  Card, CardHeader, CardBody, PageLayout,
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TablePagination,
} from '@/ds'
import { Button, Alert, Checkbox, FileUpload, ProgressBar } from '@/ds'
import Papa from 'papaparse'
import { importCashupHistoryAction, ImportRow } from '@/app/actions/cashing-up-import'
import { parseImportDate, parseImportMoney } from '@/lib/cashing-up/import-parse'
import { cashingUpLayout } from '../../_shared/nav'
import { cashupImportResultTone } from '../../_shared/status-ui'

const PREVIEW_PAGE_SIZE = 25
/** Most rows one file may hold; larger histories are imported in parts. */
const MAX_IMPORT_ROWS = 3000

interface ImportResultState {
  total: number
  succeeded: number
  failed: number
  errors: string[]
}

const DENOMINATIONS = [
  { value: 50, label: '£50' },
  { value: 20, label: '£20' },
  { value: 10, label: '£10' },
  { value: 5, label: '£5' },
  { value: 2, label: '£2' },
  { value: 1, label: '£1' },
  { value: 0.5, label: '50p' },
  { value: 0.2, label: '20p' },
  { value: 0.1, label: '10p' },
  { value: 0.05, label: '5p' },
  { value: 0.02, label: '2p' },
  { value: 0.01, label: '1p' },
]

export function ImportClient() {
  const [previewData, setPreviewData] = useState<ImportRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [result, setResult] = useState<ImportResultState | null>(null)
  const [progress, setProgress] = useState<{ processed: number; total: number } | null>(null)
  const [previewPage, setPreviewPage] = useState(0)
  const [confirmed, setConfirmed] = useState(false)

  const totalPreviewPages = Math.max(1, Math.ceil(previewData.length / PREVIEW_PAGE_SIZE))
  const visiblePreviewRows = useMemo(
    () => previewData.slice(previewPage * PREVIEW_PAGE_SIZE, (previewPage + 1) * PREVIEW_PAGE_SIZE),
    [previewData, previewPage]
  )

  const handleFiles = (files: File[]) => {
    const file = files[0]
    if (!file) return
    setError(null)
    setResult(null)
    setProgress(null)
    setPreviewData([])
    setPreviewPage(0)
    setConfirmed(false)

    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        if (results.errors.length > 0) {
          setError('Error parsing CSV: ' + results.errors[0].message)
          return
        }

        const rows: ImportRow[] = []
        const data = results.data as Record<string, string>[]
        const firstRow = data[0]
        const hasCounted = firstRow && ('Cash' in firstRow || 'Actual Cash' in firstRow)

        if (!firstRow || !('Date' in firstRow) || !hasCounted) {
          setError('Invalid CSV format. Missing required columns: Date, Cash (or Actual Cash), Card, Stripe')
          return
        }

        if (data.length > MAX_IMPORT_ROWS) {
          setError(`This file has ${data.length} rows. Import at most ${MAX_IMPORT_ROWS} at a time: split the file and import each part.`)
          return
        }

        // Money cells are read with parseImportMoney ("£1,234.50" is 1234.5); a cell it cannot
        // read stops the import with the row named, rather than going in as nought.
        const rowErrors: string[] = []
        data.forEach((row, index) => {
          const rowNumber = index + 2 // the header is row 1 of the sheet
          const problems: string[] = []
          const money = (column: string, raw: string | undefined): number | undefined => {
            const value = parseImportMoney(raw)
            if (value === null) problems.push(`${column} "${raw}" is not an amount`)
            return value ?? undefined
          }

          const cashCounts: Record<number, number> = {}
          let hasCounts = false
          DENOMINATIONS.forEach((d) => {
            const totalAmount = money(d.label, row[d.label])
            if (totalAmount !== undefined && totalAmount > 0) {
              cashCounts[d.value] = totalAmount
              hasCounts = true
            }
          })

          const counted = money('Cash', row['Cash'] || row['Actual Cash']) ?? 0
          // 'Z Report Cash' is the older name for the same column, still read so old files import.
          const expected = money('Expected Cash', row['Expected Cash'] || row['Z Report Cash'])
          const card = money('Card', row['Card']) ?? 0
          const stripe = money('Stripe', row['Stripe']) ?? 0
          if (!parseImportDate(row['Date'])) {
            problems.push(`date "${row['Date'] ?? ''}" is not YYYY-MM-DD or DD/MM/YYYY`)
          }

          if (problems.length > 0) {
            rowErrors.push(`Row ${rowNumber}: ${problems.join('; ')}`)
            return
          }

          rows.push({
            date: row['Date'],
            siteName: row['Site'] || '',
            cashCounted: counted,
            cashExpected: expected,
            card,
            stripe,
            notes: row['Notes'] || '',
            cashCounts: hasCounts ? cashCounts : undefined,
          })
        })

        if (rowErrors.length > 0) {
          const shown = rowErrors.slice(0, 10).join('\n')
          const more = rowErrors.length > 10 ? `\n…and ${rowErrors.length - 10} more` : ''
          setError(`Some cells could not be read. Fix them and upload the file again.\n${shown}${more}`)
          return
        }

        setPreviewData(rows)
        setPreviewPage(0)
        setConfirmed(false)
      },
      error: (err) => {
        setError('Failed to read file: ' + err.message)
      },
    })
  }

  const handleImport = () => {
    if (!previewData.length || !confirmed) return

    startTransition(async () => {
      const BATCH_SIZE = 50
      const total = previewData.length
      const currentResult: ImportResultState = { total, succeeded: 0, failed: 0, errors: [] }
      let processed = 0

      setProgress({ processed: 0, total })

      for (let i = 0; i < total; i += BATCH_SIZE) {
        const batch = previewData.slice(i, i + BATCH_SIZE)
        try {
          const res = await importCashupHistoryAction(batch)
          if (res.success) {
            currentResult.succeeded += res.summary.succeeded
            currentResult.failed += res.summary.failed
            if (res.errors?.length) currentResult.errors.push(...res.errors)
          } else {
            currentResult.failed += batch.length
            currentResult.errors.push(`Batch failed: ${res.errors.join(', ')}`)
          }
          setResult({ ...currentResult })
          processed += batch.length
          setProgress({ processed: Math.min(processed, total), total })
        } catch (err: unknown) {
          currentResult.failed += batch.length
          currentResult.errors.push(`Batch error: ${err instanceof Error ? err.message : 'Unknown error'}`)
          setResult({ ...currentResult })
        }
      }

      setProgress(null)
    })
  }

  return (
    <PageLayout {...cashingUpLayout('Import: past cash-ups from a spreadsheet')}>
      {/* Instructions */}
      <Card>
        <CardHeader title="Import Historic Cashing Up" subtitle="Upload CSV files with historic cash-up data" />
        <CardBody>
          <div className="text-sm text-text-muted space-y-2">
            <p>Use this tool to import historic cashing up data from spreadsheets or previous systems.</p>
            <ul className="list-disc pl-5 space-y-1">
              <li>Required columns: <strong>Date</strong> (YYYY-MM-DD or DD/MM/YYYY), <strong>Actual Cash</strong>, <strong>Card</strong>, <strong>Stripe</strong></li>
              <li>Optional: <strong>Expected Cash</strong> (the till&apos;s cashing up figure), <strong>Site</strong>, <strong>Notes</strong>, denomination totals</li>
              <li>Amounts may include £ and commas, such as £1,234.50.</li>
              <li>Days are imported as approved if you can approve cash-ups, otherwise as submitted for approval. A date that already has a cash-up is skipped.</li>
            </ul>
          </div>
        </CardBody>
      </Card>

      {/* File upload */}
      <Card>
        <CardHeader title="Upload Data" />
        <CardBody className="space-y-4">
          <FileUpload
            accept=".csv"
            onFiles={handleFiles}
            hint="CSV files only"
          />

          {error && (
            <Alert tone="danger">
              <span className="whitespace-pre-line">{error}</span>
            </Alert>
          )}

          {progress && (
            <div className="space-y-2">
              <div className="flex justify-between text-sm text-text-muted">
                <span>Importing…</span>
                <span>{Math.round((progress.processed / progress.total) * 100)}%</span>
              </div>
              <ProgressBar value={(progress.processed / progress.total) * 100} tone="primary" size="md" label="Import progress" />
              <p className="text-xs text-text-soft text-center">
                Processed {progress.processed} of {progress.total} rows
              </p>
            </div>
          )}

          {result && !progress && (
            <Alert tone={cashupImportResultTone(result.failed)} title={result.failed === 0 ? 'Import successful' : 'Import status'}>
              <p>Total: {result.total} | Succeeded: {result.succeeded} | Failed: {result.failed}</p>
              {result.errors.length > 0 && (
                <div className="mt-2 max-h-32 overflow-y-auto">
                  <ul className="list-disc pl-5 text-xs font-mono">
                    {result.errors.map((e, i) => <li key={i}>{e}</li>)}
                  </ul>
                </div>
              )}
            </Alert>
          )}
        </CardBody>
      </Card>

      {/* Preview table */}
      {previewData.length > 0 && !progress && (
        <Card>
          <CardHeader
            title={`Preview (${previewData.length} Rows)`}
            action={
              <div className="flex flex-wrap items-center justify-end gap-3">
                <Checkbox
                  label="Confirm import"
                  checked={confirmed}
                  onChange={(checked) => setConfirmed(checked)}
                />
                <Button variant="primary" size="sm" onClick={handleImport} loading={isPending} disabled={!confirmed}>
                  Import {previewData.length} Rows
                </Button>
              </div>
            }
          />
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Site</TableHead>
                <TableHead align="right">Cash</TableHead>
                <TableHead align="right">Expected cash</TableHead>
                <TableHead align="right">Card</TableHead>
                <TableHead align="right">Stripe</TableHead>
                <TableHead>Notes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visiblePreviewRows.map((row, i) => (
                <TableRow key={`${row.date}-${previewPage}-${i}`}>
                  <TableCell>{row.date}</TableCell>
                  <TableCell className="text-text-muted">{row.siteName || '-'}</TableCell>
                  <TableCell align="right" className="font-mono">
                    {'£'}{row.cashCounted?.toFixed(2)}
                  </TableCell>
                  <TableCell align="right" className="font-mono text-text-muted">
                    {row.cashExpected !== undefined ? `£${row.cashExpected.toFixed(2)}` : '-'}
                  </TableCell>
                  <TableCell align="right" className="font-mono">{'£'}{row.card.toFixed(2)}</TableCell>
                  <TableCell align="right" className="font-mono">{'£'}{row.stripe.toFixed(2)}</TableCell>
                  <TableCell className="text-text-muted truncate max-w-[150px]">{row.notes || '-'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {previewData.length > PREVIEW_PAGE_SIZE && (
            <TablePagination
              page={previewPage + 1}
              totalPages={totalPreviewPages}
              onPageChange={(page) => setPreviewPage(Math.min(totalPreviewPages - 1, Math.max(0, page - 1)))}
              pageSize={PREVIEW_PAGE_SIZE}
              totalItems={previewData.length}
            />
          )}
        </Card>
      )}
    </PageLayout>
  )
}
