'use client'

import { useState } from 'react'
import Papa from 'papaparse'
import { Alert, Badge, Button, Card, CardBody, CardHeader, DataTable, Empty, FileButton, FormFooter, Icon, toast } from '@/ds'
import { Customer } from '@/types/database'
import { cn, formatPhoneForStorage } from '@/lib/utils'
import {
  CUSTOMER_IMPORT_ROW_LABEL,
  CUSTOMER_IMPORT_ROW_TINT,
  CUSTOMER_IMPORT_ROW_TONE,
  type CustomerImportRowStatus,
} from '@/app/(authenticated)/customers/_shared/status-ui'

/** What the parent actually managed to do with the rows we handed it. */
export interface CustomerImportOutcome {
  success: boolean
  /** Customers written to the database */
  created?: number
  /** Rows the server refused (invalid, duplicate in file, or already on record) */
  skipped?: number
  /** The server's breakdown of `skipped`, when it gives one. */
  skippedInvalid?: number
  skippedDuplicateInFile?: number
  skippedExisting?: number
  error?: string
}

interface CustomerImportProps {
  onImportComplete: (customers: Omit<Customer, 'id' | 'created_at'>[]) => Promise<CustomerImportOutcome>
  onCancel: () => void
  /** Called from the result screen once an import has written customers. Defaults to onCancel. */
  onFinished?: () => void
  /**
   * @deprecated Ignored. The list only ever held one page of customers, so the preview marked
   * rows Valid that the server then skipped. The server checks every customer on record.
   */
  existingCustomers?: Customer[]
}

const REQUIRED_HEADERS = ['first_name', 'mobile_number']

interface ParsedCustomer {
  /** The row's position in the file (1 = the first row under the headers): the stable key. */
  rowNumber: number
  first_name: string
  last_name?: string
  email?: string
  mobile_number: string
  /** What the file said, shown when it could not be read as a phone number. */
  rawMobile: string
  isValid: boolean
  isDuplicate?: boolean
  errors: string[]
}

interface ImportResult {
  created: number
  /** Rows the preview flagged and never sent. */
  notSent: number
  skippedExisting: number
  skippedDuplicateInFile: number
  skippedInvalid: number
  /** Rows the server skipped without saying why (an older action result). */
  skippedOther: number
  total: number
}

function rowStatus(row: ParsedCustomer): CustomerImportRowStatus {
  if (row.isValid) return 'valid'
  return row.isDuplicate ? 'duplicate' : 'invalid'
}

function normalizePhoneNumber(number: string): string {
  return formatPhoneForStorage(number, { defaultCountryCode: '44' })
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

interface RawRow {
  first_name?: string
  last_name?: string
  email?: string
  mobile_number?: string
}

/**
 * Checks every row of the file. Each phone is normalised once and counted in a Map, so the
 * in-file duplicate check is linear rather than comparing every row with every other.
 *
 * Customers already on record are not checked here: the screen only ever had one page of them,
 * so the check was wrong for everyone else. The server skips them on import and says how many.
 */
export function validateCustomerRows(rows: RawRow[]): ParsedCustomer[] {
  const normalised = rows.map((row) => {
    const raw = row.mobile_number?.trim()
    if (!raw) return { phone: '', phoneError: false }
    try {
      return { phone: normalizePhoneNumber(raw), phoneError: false }
    } catch {
      return { phone: '', phoneError: true }
    }
  })

  const phoneCounts = new Map<string, number>()
  for (const { phone } of normalised) {
    if (phone) phoneCounts.set(phone, (phoneCounts.get(phone) ?? 0) + 1)
  }

  return rows.map((row, index) => {
    const errors: string[] = []
    let isDuplicate = false
    const { phone, phoneError } = normalised[index]

    if (!row.first_name?.trim()) {
      errors.push('First name is required')
    }

    if (phoneError) {
      errors.push('Invalid phone number format')
    } else if (!phone) {
      errors.push('Mobile number is required')
    } else if ((phoneCounts.get(phone) ?? 0) > 1) {
      errors.push('Duplicate mobile number within this file')
      isDuplicate = true
    }

    const email = row.email?.trim() ?? ''
    if (email && !EMAIL_PATTERN.test(email.toLowerCase())) {
      errors.push('Invalid email address')
    }

    return {
      rowNumber: index + 1,
      first_name: row.first_name?.trim() ?? '',
      last_name: row.last_name?.trim(),
      email: email ? email.toLowerCase() : undefined,
      mobile_number: phone,
      rawMobile: row.mobile_number?.trim() ?? '',
      isValid: errors.length === 0,
      isDuplicate,
      errors,
    }
  })
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`
}

export function CustomerImport({ onImportComplete, onCancel, onFinished }: CustomerImportProps) {
  const [parsedData, setParsedData] = useState<ParsedCustomer[]>([])
  const [isPreviewMode, setIsPreviewMode] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [result, setResult] = useState<ImportResult | null>(null)

  const downloadTemplate = () => {
    const headers = ['first_name', 'last_name', 'email', 'mobile_number']
    const sampleData = ['John', 'Doe', 'john@example.com', '07123456789']
    const csvContent = [
      headers.join(','),
      sampleData.join(',')
    ].join('\n')

    const blob = new Blob([csvContent], { type: 'text/csv' })
    const url = window.URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', 'customer_import_template.csv')
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    window.URL.revokeObjectURL(url)
  }

  // FileButton clears its input after every pick, so the same file can be picked again.
  const handleFileUpload = (files: File[]) => {
    const file = files[0]
    if (!file) return

    // Browsers disagree about the MIME type of a .csv file: Excel on Windows
    // reports application/vnd.ms-excel and some report nothing at all, so a
    // strict text/csv check rejected perfectly valid files. Trust the extension.
    if (!file.name.toLowerCase().endsWith('.csv')) {
      toast.error('Please upload a CSV file')
      return
    }

    Papa.parse<Record<string, string>>(file, {
      header: true,
      skipEmptyLines: 'greedy',
      // Headers are lower-cased so exports that title-case them (First_Name)
      // still line up with the template.
      transformHeader: (header) => header.trim().toLowerCase(),
      transform: (value) => value.trim(),
      complete: (results) => {
        // A ragged row is a row-level problem: the preview already flags it as
        // invalid, so only structural failures (unreadable quoting or delimiter)
        // should reject the whole file.
        const fatalErrors = results.errors.filter(error => error.type !== 'FieldMismatch')
        if (fatalErrors.length > 0) {
          toast.error(`Could not read that CSV: ${fatalErrors[0].message}`)
          return
        }

        const headers = results.meta.fields ?? []
        const missingHeaders = REQUIRED_HEADERS.filter(h => !headers.includes(h))
        if (missingHeaders.length > 0) {
          toast.error(`Missing required headers: ${missingHeaders.join(', ')}`)
          return
        }

        const rows = results.data.filter(row => Object.values(row).some(value => Boolean(value)))
        if (rows.length === 0) {
          toast.error('CSV file is empty or contains only headers.')
          return
        }

        const validatedCustomers = validateCustomerRows(rows)

        setParsedData(validatedCustomers)
        setResult(null)
        setIsPreviewMode(true)
      },
      error: (error) => {
        console.error('Error reading CSV file:', error)
        toast.error('Could not read that CSV file')
      },
    })
  }

  const handleImport = async () => {
    const validCustomers = parsedData.filter(c => c.isValid)
    if (validCustomers.length === 0) {
      toast.error('No valid customers to import.')
      return
    }

    setIsImporting(true)
    try {
      const customersToImport = validCustomers.map(({ first_name, last_name, email, mobile_number }) => ({
        first_name,
        last_name: last_name || '',
        email: email || undefined,
        mobile_number,
      }))
      const outcome = await onImportComplete(customersToImport)

      if (!outcome?.success) {
        // Stay on the preview so the file can be corrected and retried.
        toast.error(outcome?.error || 'Failed to import customers')
        return
      }

      const skippedExisting = outcome.skippedExisting ?? 0
      const skippedDuplicateInFile = outcome.skippedDuplicateInFile ?? 0
      const skippedInvalid = outcome.skippedInvalid ?? 0
      const explained = skippedExisting + skippedDuplicateInFile + skippedInvalid
      setResult({
        created: outcome.created ?? 0,
        notSent: parsedData.length - validCustomers.length,
        skippedExisting,
        skippedDuplicateInFile,
        skippedInvalid,
        skippedOther: Math.max(0, (outcome.skipped ?? explained) - explained),
        total: parsedData.length,
      })
    } catch (error) {
      console.error('Error importing customers:', error)
      toast.error('Failed to import customers')
    } finally {
      setIsImporting(false)
    }
  }

  const startAgain = () => {
    setParsedData([])
    setResult(null)
    setIsPreviewMode(false)
  }

  const handleClose = () => {
    setParsedData([])
    setIsPreviewMode(false)
    onCancel()
  }

  const validCount = parsedData.filter(c => c.isValid).length

  // The reasons are printed, not hidden in a hover title, so they show on a phone and are read out.
  const statusCell = (c: ParsedCustomer) => {
    const status = rowStatus(c)
    return (
      <div className="space-y-1">
        <Badge tone={CUSTOMER_IMPORT_ROW_TONE[status]}>{CUSTOMER_IMPORT_ROW_LABEL[status]}</Badge>
        {c.errors.length > 0 && (
          <ul className={cn('text-xs', status === 'duplicate' ? 'text-warning-fg' : 'text-danger-fg')}>
            {c.errors.map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  const phoneText = (c: ParsedCustomer) => c.mobile_number || c.rawMobile || '-'

  if (result) {
    const skippedLines = [
      result.skippedExisting > 0 && `${plural(result.skippedExisting, 'customer')} already on record`,
      result.skippedDuplicateInFile > 0 && `${plural(result.skippedDuplicateInFile, 'duplicate')} within the file`,
      result.skippedInvalid > 0 && `${plural(result.skippedInvalid, 'row')} the server could not accept`,
      result.skippedOther > 0 && `${plural(result.skippedOther, 'row')} skipped by the server`,
      result.notSent > 0 && `${plural(result.notSent, 'row')} flagged in the preview and not sent`,
    ].filter((line): line is string => Boolean(line))

    return (
      <>
        <Card>
          <CardHeader title="Import Complete" subtitle={`${plural(result.total, 'row')} in the file`} />
          <CardBody className="space-y-4">
            <Alert
              tone={result.created > 0 ? 'success' : 'warning'}
              title={result.created > 0 ? `Imported ${plural(result.created, 'customer')}` : 'No customers imported'}
              role="status"
            >
              {skippedLines.length > 0 ? (
                <>
                  <p>Skipped:</p>
                  <ul className="list-disc pl-5">
                    {skippedLines.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>Every row was imported.</p>
              )}
            </Alert>
          </CardBody>
        </Card>
        <FormFooter>
          <Button variant="secondary" onClick={startAgain}>
            Import Another File
          </Button>
          <Button variant="primary" onClick={onFinished ?? onCancel}>
            View Customers
          </Button>
        </FormFooter>
      </>
    )
  }

  // A fragment, so the card and the footer are separate blocks in the page's own spacing.
  return (
    <>
      <Card>
        <CardHeader
          title={isPreviewMode ? 'Preview Import' : 'CSV File'}
          subtitle={
            isPreviewMode
              ? 'Review the data before importing: invalid rows are skipped, and so are customers already on record'
              : 'Columns: first_name, last_name, email, mobile_number. Customers already on record are skipped on import'
          }
          action={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button variant="secondary" size="sm" icon={<Icon name="download" size={14} />} onClick={downloadTemplate}>
                Download Template
              </Button>
              {!isPreviewMode && (
                // Primary, as the hand-built upload label it replaces was: picking the file is
                // this card's main action, with Download Template the secondary one beside it.
                <FileButton
                  variant="primary"
                  size="sm"
                  accept=".csv"
                  icon={<Icon name="upload" size={14} />}
                  onFiles={handleFileUpload}
                >
                  Upload CSV
                </FileButton>
              )}
            </div>
          }
        />

        {isPreviewMode ? (
          <DataTable<ParsedCustomer>
            data={parsedData}
            getRowKey={(row: ParsedCustomer) => row.rowNumber}
            emptyMessage="No rows to preview"
            bordered={false}
            className="max-shell:p-4"
            columns={[
              { key: 'row', header: 'Row', cell: (c: ParsedCustomer) => <span className="text-sm text-text-muted">{c.rowNumber}</span> },
              { key: 'first_name', header: 'First Name', cell: (c: ParsedCustomer) => <span className="text-sm text-text">{c.first_name || '-'}</span> },
              { key: 'last_name', header: 'Last Name', cell: (c: ParsedCustomer) => <span className="text-sm text-text">{c.last_name || '-'}</span> },
              { key: 'email', header: 'Email', cell: (c: ParsedCustomer) => <span className="text-sm text-text">{c.email || '-'}</span> },
              { key: 'mobile_number', header: 'Mobile Number', cell: (c: ParsedCustomer) => <span className="text-sm text-text">{phoneText(c)}</span> },
              { key: 'status', header: 'Status', cell: statusCell },
            ]}
            renderMobileCard={(c: ParsedCustomer) => (
              <div className={cn('p-3', CUSTOMER_IMPORT_ROW_TINT[rowStatus(c)])}>
                <div className="font-medium text-sm">
                  <span className="text-text-muted">Row {c.rowNumber}: </span>
                  {c.first_name || '-'} {c.last_name || ''}
                </div>
                <div className="text-sm text-text-muted">{phoneText(c)}</div>
                {c.email && <div className="text-sm text-text-muted">{c.email}</div>}
                <div className="mt-2">{statusCell(c)}</div>
              </div>
            )}
          />
        ) : (
          <CardBody>
            <Empty
              size="sm"
              icon="document"
              title="No file uploaded"
              description="Upload a CSV file to begin importing customers."
            />
          </CardBody>
        )}
      </Card>

      {isPreviewMode && (
        <FormFooter>
          <Button variant="secondary" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={handleImport}
            disabled={validCount === 0 || isImporting}
            loading={isImporting}
          >
            {`Import ${validCount} ${validCount === 1 ? 'Customer' : 'Customers'}`}
          </Button>
        </FormFooter>
      )}
    </>
  )
}
