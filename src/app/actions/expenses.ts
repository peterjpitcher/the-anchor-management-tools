'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { checkUserPermission } from './rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { createClient } from '@/lib/supabase/server'
import { logger } from '@/lib/logger'
import { getTodayIsoDate } from '@/lib/dateUtils'
import {
  validateFileType,
  optimiseImage,
  extensionForMimeType,
  type ValidMimeType,
} from '@/lib/expenses/imageProcessor'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Expense {
  id: string
  expense_date: string
  company_ref: string
  justification: string
  amount: number
  vat_applicable: boolean
  vat_amount: number
  notes: string | null
  created_by: string | null
  created_at: string
  updated_at: string
  file_count: number
}

export interface ExpenseFile {
  id: string
  expense_id: string
  storage_path: string
  file_name: string
  mime_type: string
  file_size_bytes: number | null
  uploaded_by: string | null
  uploaded_at: string
  signed_url?: string
}

export interface ExpenseStats {
  quarterTotal: number
  vatReclaimable: number
  missingReceipts: number
  supplierSpend: Array<{ supplier: string; amount: number }>
}

export interface ExpenseFilters {
  dateFrom?: string
  dateTo?: string
  companySearch?: string
}

// ---------------------------------------------------------------------------
// Insight Types
// ---------------------------------------------------------------------------

export type ExpenseGranularity = 'monthly' | 'quarterly' | 'annually' | 'all'

interface ExpenseInsightBar {
  label: string
  periodStart: string
  amount: number
  vatAmount: number
}

interface ExpenseCompanyBreakdown {
  companyRef: string
  totalAmount: number
  totalVat: number
  count: number
}

export interface ExpenseInsightsData {
  bars: ExpenseInsightBar[]
  totals: { totalAmount: number; totalVat: number; count: number }
  byCompany: ExpenseCompanyBreakdown[]
}

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

/** The largest value a numeric(10,2) column holds. */
const MAX_MONEY = 99_999_999.99

/** True when the number has no more than two decimal places (allowing for float noise). */
function hasAtMostTwoDecimals(value: number): boolean {
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-6
}

const moneySchema = (label: string) =>
  z
    .number({ invalid_type_error: `${label} must be a number` })
    .finite(`${label} must be a number`)
    .max(MAX_MONEY, `${label} is too large`)
    .refine(hasAtMostTwoDecimals, `${label} can have at most 2 decimal places`)

const expenseIdSchema = z.string().uuid('Invalid expense ID')

const expenseSchema = z
  .object({
    expense_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format'),
    company_ref: z.string().min(1, 'Company/ref is required').max(200, 'Max 200 characters'),
    justification: z.string().min(1, 'Justification is required').max(500, 'Max 500 characters'),
    amount: moneySchema('Amount').refine((value) => value > 0, 'Amount must be greater than 0'),
    vat_applicable: z.boolean(),
    vat_amount: moneySchema('VAT amount').refine((value) => value >= 0, 'VAT amount must be >= 0'),
    notes: z.string().max(2000, 'Max 2000 characters').nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.vat_amount > value.amount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['vat_amount'],
        message: 'VAT amount cannot exceed the gross amount',
      })
    }
    if (!value.vat_applicable && value.vat_amount !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['vat_amount'],
        message: 'VAT amount must be 0 when VAT is not applicable',
      })
    }
  })

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const EXPENSE_RECEIPTS_BUCKET = 'expense-receipts'
const MAX_FILES_PER_EXPENSE = 10
const MAX_FILE_SIZE = 20 * 1024 * 1024 // 20MB

async function requireExpensePermission(action: 'view' | 'manage'): Promise<{
  userId: string
  userEmail: string
}> {
  // One sign-in lookup, shared with the permission check. A signed-out caller still gets
  // "Insufficient permissions", as it did when the permission check looked the user up itself.
  const { user } = await getCurrentUser()
  if (!user) {
    throw new Error('Insufficient permissions')
  }
  const canDo = await checkUserPermission('expenses', action, user.id)
  if (!canDo) {
    throw new Error('Insufficient permissions')
  }
  return { userId: user.id, userEmail: user.email ?? '' }
}

/** The columns the expense list maps, plus the file ids it counts. */
const EXPENSE_LIST_COLUMNS =
  'id, expense_date, company_ref, justification, amount, vat_applicable, vat_amount, notes, created_by, created_at, updated_at, expense_files(id)'

/** Make a search term match literally inside an ILIKE pattern. */
function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`)
}

function revalidateExpensePaths(): void {
  revalidatePath('/expenses')
}

// ---------------------------------------------------------------------------
// QUERIES
// ---------------------------------------------------------------------------

/**
 * Fetch expenses with optional date range and company search filters.
 * Includes a file_count for each expense.
 */
export async function getExpenses(
  filters: ExpenseFilters = {}
): Promise<{ success: boolean; data?: Expense[]; error?: string }> {
  try {
    await requireExpensePermission('view')
    const supabase = await createClient()

    // Supabase stops at 1,000 rows without saying so, so every page is read. The order ends on
    // `id` so the page boundaries neither overlap nor skip when several expenses share a date.
    // The query is rebuilt for each page because a Supabase builder runs only once.
    let data: Record<string, unknown>[]
    try {
      data = await fetchAllRows<Record<string, unknown>>(
        (from, to) => {
          let query = supabase
            .from('expenses')
            .select(EXPENSE_LIST_COLUMNS)
            .order('expense_date', { ascending: false })
            .order('id', { ascending: false })

          if (filters.dateFrom) {
            query = query.gte('expense_date', filters.dateFrom)
          }
          if (filters.dateTo) {
            query = query.lte('expense_date', filters.dateTo)
          }
          const companySearch = filters.companySearch?.trim()
          if (companySearch) {
            query = query.ilike('company_ref', `%${escapeLikePattern(companySearch)}%`)
          }

          return query.range(from, to)
        },
        { label: 'expenses' }
      )
    } catch (error) {
      logger.error('Failed to fetch expenses', { error: error instanceof Error ? error : new Error(String(error)) })
      return { success: false, error: 'Failed to fetch expenses' }
    }

    const expenses: Expense[] = data.map((row: Record<string, unknown>) => ({
      id: row.id as string,
      expense_date: row.expense_date as string,
      company_ref: row.company_ref as string,
      justification: row.justification as string,
      amount: Number(row.amount),
      vat_applicable: row.vat_applicable as boolean,
      vat_amount: Number(row.vat_amount),
      notes: (row.notes as string | null) ?? null,
      created_by: (row.created_by as string | null) ?? null,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
      file_count: Array.isArray(row.expense_files) ? row.expense_files.length : 0,
    }))

    return { success: true, data: expenses }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to fetch expenses'
    return { success: false, error: message }
  }
}

/**
 * Return stats for the current calendar quarter:
 * - Quarter total spend
 * - VAT reclaimable total
 * - Count of expenses missing receipt files
 */
export async function getExpenseStats(): Promise<{
  success: boolean
  data?: ExpenseStats
  error?: string
}> {
  try {
    await requireExpensePermission('view')
    const supabase = await createClient()

    // Determine current quarter boundaries using London timezone
    const todayStr = getTodayIsoDate() // YYYY-MM-DD in Europe/London
    const [yearStr, monthStr] = todayStr.split('-')
    const year = parseInt(yearStr, 10)
    const month = parseInt(monthStr, 10) - 1 // 0-indexed

    const quarterMonth = Math.floor(month / 3) * 3
    const qStartStr = `${year}-${String(quarterMonth + 1).padStart(2, '0')}-01`
    // Last day of quarter: day 0 of the month after the quarter
    const qEndDate = new Date(year, quarterMonth + 3, 0)
    const qEndStr = `${year}-${String(quarterMonth + 3).padStart(2, '0')}-${String(qEndDate.getDate()).padStart(2, '0')}`

    // Fetch all expenses for this quarter with file info
    const { data, error } = await supabase
      .from('expenses')
      .select('id, amount, vat_applicable, vat_amount, company_ref, expense_files(id)')
      .gte('expense_date', qStartStr)
      .lte('expense_date', qEndStr)

    if (error) {
      logger.error('Failed to fetch expense stats', { error: error as unknown as Error })
      return { success: false, error: 'Failed to fetch expense stats' }
    }

    const rows = data ?? []
    let quarterTotal = 0
    let vatReclaimable = 0
    let missingReceipts = 0
    const supplierTotals = new Map<string, number>()

    for (const row of rows) {
      const amount = Number(row.amount)
      quarterTotal += amount
      if (row.vat_applicable) {
        vatReclaimable += Number(row.vat_amount)
      }
      const supplier = String(row.company_ref ?? '').trim() || 'Unknown supplier'
      supplierTotals.set(supplier, (supplierTotals.get(supplier) ?? 0) + amount)
      const fileCount = Array.isArray(row.expense_files) ? row.expense_files.length : 0
      if (fileCount === 0) {
        missingReceipts++
      }
    }

    return {
      success: true,
      data: {
        quarterTotal: Math.round(quarterTotal * 100) / 100,
        vatReclaimable: Math.round(vatReclaimable * 100) / 100,
        missingReceipts,
        supplierSpend: Array.from(supplierTotals.entries())
          .map(([supplier, amount]) => ({ supplier, amount: Math.round(amount * 100) / 100 }))
          .sort((a, b) => b.amount - a.amount)
          .slice(0, 8),
      },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to fetch expense stats'
    return { success: false, error: message }
  }
}

// ---------------------------------------------------------------------------
// MUTATIONS
// ---------------------------------------------------------------------------

/**
 * Create a new expense record.
 */
export async function createExpense(formData: {
  expense_date: string
  company_ref: string
  justification: string
  amount: number
  vat_applicable: boolean
  vat_amount: number
  notes?: string | null
}): Promise<{ success?: boolean; error?: string; data?: { id: string } }> {
  try {
    const { userId } = await requireExpensePermission('manage')

    const parsed = expenseSchema.safeParse(formData)
    if (!parsed.success) {
      return { error: parsed.error.errors[0]?.message ?? 'Validation failed' }
    }

    const supabase = await createClient()
    const { data, error } = await supabase
      .from('expenses')
      .insert({
        expense_date: parsed.data.expense_date,
        company_ref: parsed.data.company_ref,
        justification: parsed.data.justification,
        amount: parsed.data.amount,
        vat_applicable: parsed.data.vat_applicable,
        vat_amount: parsed.data.vat_amount,
        notes: parsed.data.notes ?? null,
        created_by: userId,
      })
      .select('id')
      .single()

    if (error || !data) {
      logger.error('Failed to create expense', { error: error as unknown as Error })
      return { error: 'Failed to create expense' }
    }

    await logAuditEvent({
      user_id: userId,
      operation_type: 'create',
      resource_type: 'expense',
      resource_id: data.id,
      operation_status: 'success',
      additional_info: { amount: parsed.data.amount },
    })

    revalidateExpensePaths()
    return { success: true, data: { id: data.id } }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to create expense'
    return { error: message }
  }
}

/**
 * Update an existing expense record.
 */
export async function updateExpense(formData: {
  id: string
  expense_date: string
  company_ref: string
  justification: string
  amount: number
  vat_applicable: boolean
  vat_amount: number
  notes?: string | null
}): Promise<{ success?: boolean; error?: string }> {
  try {
    const { userId } = await requireExpensePermission('manage')

    const { id, ...rest } = formData
    if (!id) return { error: 'Expense ID is required' }
    if (!expenseIdSchema.safeParse(id).success) return { error: 'Invalid expense ID' }

    const parsed = expenseSchema.safeParse(rest)
    if (!parsed.success) {
      return { error: parsed.error.errors[0]?.message ?? 'Validation failed' }
    }

    const supabase = await createClient()
    const { data: updated, error } = await supabase
      .from('expenses')
      .update({
        expense_date: parsed.data.expense_date,
        company_ref: parsed.data.company_ref,
        justification: parsed.data.justification,
        amount: parsed.data.amount,
        vat_applicable: parsed.data.vat_applicable,
        vat_amount: parsed.data.vat_amount,
        notes: parsed.data.notes ?? null,
      })
      .eq('id', id)
      .select('id')
      .maybeSingle()

    if (error) {
      logger.error('Failed to update expense', { error: error as unknown as Error })
      return { error: 'Failed to update expense' }
    }
    // No row matched: the expense was deleted (or never existed), so nothing was saved.
    if (!updated) {
      return { error: 'Expense not found' }
    }

    await logAuditEvent({
      user_id: userId,
      operation_type: 'update',
      resource_type: 'expense',
      resource_id: id,
      operation_status: 'success',
    })

    revalidateExpensePaths()
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to update expense'
    return { error: message }
  }
}

/**
 * Delete an expense and all associated files from storage.
 * The DB cascade handles expense_files rows, but storage objects
 * must be cleaned up manually.
 */
export async function deleteExpense(
  id: string
): Promise<{ success?: boolean; error?: string }> {
  try {
    const { userId } = await requireExpensePermission('manage')
    if (!id) return { error: 'Expense ID is required' }
    if (!expenseIdSchema.safeParse(id).success) return { error: 'Invalid expense ID' }

    const supabase = await createClient()

    const { data: filePaths, error } = await supabase.rpc('delete_expense_atomic', {
      p_expense_id: id,
    })

    if (error) {
      logger.error('Failed to delete expense', { error: error as unknown as Error })
      if (error.message?.includes('Expense not found')) {
        return { error: 'Expense not found' }
      }
      return { error: 'Failed to delete expense' }
    }

    // Clean up storage objects
    const paths = Array.isArray(filePaths) ? filePaths : []
    if (paths.length > 0) {
      const { error: storageError } = await supabase.storage
        .from(EXPENSE_RECEIPTS_BUCKET)
        .remove(paths)

      if (storageError) {
        // Non-fatal: DB rows are already deleted; log for manual reconciliation
        logger.error('Failed to clean up expense storage files', {
          error: storageError as unknown as Error,
          metadata: { expense_id: id, paths },
        })
      }
    }

    await logAuditEvent({
      user_id: userId,
      operation_type: 'delete',
      resource_type: 'expense',
      resource_id: id,
      operation_status: 'success',
    })

    revalidateExpensePaths()
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to delete expense'
    return { error: message }
  }
}

// ---------------------------------------------------------------------------
// FILE OPERATIONS
// ---------------------------------------------------------------------------

/**
 * Upload one or more receipt files for an expense.
 * Server-side validates magic bytes, rejects unsupported types,
 * resizes images to max 2000px, compresses JPEG to 80% quality,
 * and converts HEIC to JPEG.
 */
export async function uploadExpenseFile(
  formData: FormData
): Promise<{ success?: boolean; error?: string; data?: ExpenseFile[] }> {
  try {
    const { userId } = await requireExpensePermission('manage')

    const expenseId = formData.get('expense_id') as string | null
    if (!expenseId) return { error: 'Expense ID is required' }
    if (!expenseIdSchema.safeParse(expenseId).success) return { error: 'Invalid expense ID' }

    const supabase = await createClient()

    // Verify the expense exists
    const { data: expense, error: expenseError } = await supabase
      .from('expenses')
      .select('id')
      .eq('id', expenseId)
      .single()

    if (expenseError || !expense) {
      return { error: 'Expense not found' }
    }

    // Check existing file count
    const { count: existingCount } = await supabase
      .from('expense_files')
      .select('id', { count: 'exact', head: true })
      .eq('expense_id', expenseId)

    const currentCount = existingCount ?? 0

    // Collect files from form data
    const files: File[] = []
    for (const [, value] of formData.entries()) {
      if (value instanceof File && value.size > 0) {
        files.push(value)
      }
    }

    if (files.length === 0) return { error: 'No files provided' }

    if (currentCount + files.length > MAX_FILES_PER_EXPENSE) {
      return {
        error: `Maximum ${MAX_FILES_PER_EXPENSE} files per expense. Currently ${currentCount}, trying to add ${files.length}.`,
      }
    }

    // Validate individual file sizes
    for (const file of files) {
      if (file.size > MAX_FILE_SIZE) {
        return { error: `File "${file.name}" exceeds 20MB limit` }
      }
    }

    // Process files in parallel
    const results = await Promise.allSettled(
      files.map(async (file) => {
        const rawBuffer = Buffer.from(await file.arrayBuffer())

        // Validate magic bytes
        const typeResult = validateFileType(rawBuffer)
        if (!typeResult.valid || !typeResult.mimeType) {
          throw new Error(`File "${file.name}" has an unsupported file type`)
        }

        const detectedMime = typeResult.mimeType

        // Optimise image (PDFs pass through)
        const optimised = await optimiseImage(rawBuffer, detectedMime)

        // Determine file extension based on output mime
        const ext = extensionForMimeType(optimised.mimeType)
        const fileId = crypto.randomUUID()
        const storagePath = `${expenseId}/${fileId}.${ext}`

        // Upload to Supabase storage
        const { error: uploadError } = await supabase.storage
          .from(EXPENSE_RECEIPTS_BUCKET)
          .upload(storagePath, optimised.buffer, {
            upsert: false,
            contentType: optimised.mimeType,
          })

        if (uploadError) {
          throw new Error(`Failed to upload "${file.name}": ${uploadError.message}`)
        }

        // Record metadata in DB
        const { data: record, error: recordError } = await supabase
          .from('expense_files')
          .insert({
            expense_id: expenseId,
            storage_path: storagePath,
            file_name: file.name,
            mime_type: optimised.mimeType,
            file_size_bytes: optimised.optimisedSizeBytes,
            uploaded_by: userId,
          })
          .select('*')
          .single()

        if (recordError || !record) {
          // Attempt to clean up the storage object
          await supabase.storage.from(EXPENSE_RECEIPTS_BUCKET).remove([storagePath])
          throw new Error(`Failed to record metadata for "${file.name}"`)
        }

        // The count check above can race another upload to the same expense, so the limit is
        // checked again now this file is recorded. Over the limit, this file is taken back out.
        const { count: countAfter, error: countAfterError } = await supabase
          .from('expense_files')
          .select('id', { count: 'exact', head: true })
          .eq('expense_id', expenseId)

        if (!countAfterError && (countAfter ?? 0) > MAX_FILES_PER_EXPENSE) {
          const { error: rollbackError } = await supabase.from('expense_files').delete().eq('id', record.id)
          if (rollbackError) {
            logger.error('Failed to take back an expense file over the limit', {
              error: rollbackError as unknown as Error,
              metadata: { expense_id: expenseId, file_id: record.id },
            })
          } else {
            await supabase.storage.from(EXPENSE_RECEIPTS_BUCKET).remove([storagePath])
          }
          throw new Error(`Maximum ${MAX_FILES_PER_EXPENSE} files per expense: "${file.name}" was not added`)
        }

        return record as ExpenseFile
      })
    )

    // Collect successes and failures
    const uploaded: ExpenseFile[] = []
    const errors: string[] = []

    for (const result of results) {
      if (result.status === 'fulfilled') {
        uploaded.push(result.value)
      } else {
        errors.push(result.reason?.message ?? 'Unknown upload error')
      }
    }

    if (uploaded.length > 0) {
      await logAuditEvent({
        user_id: userId,
        operation_type: 'create',
        resource_type: 'expense_file',
        resource_id: expenseId,
        operation_status: 'success',
        additional_info: {
          file_count: uploaded.length,
          file_ids: uploaded.map((f) => f.id),
        },
      })
    }

    revalidateExpensePaths()

    if (errors.length > 0 && uploaded.length === 0) {
      return { error: errors.join('; ') }
    }

    if (errors.length > 0) {
      // Partial success
      return {
        success: true,
        error: `${uploaded.length} file(s) uploaded, ${errors.length} failed: ${errors.join('; ')}`,
        data: uploaded,
      }
    }

    return { success: true, data: uploaded }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to upload files'
    return { error: message }
  }
}

/**
 * Delete a single expense file from storage and DB.
 */
export async function deleteExpenseFile(
  fileId: string
): Promise<{ success?: boolean; error?: string }> {
  try {
    const { userId } = await requireExpensePermission('manage')
    if (!fileId) return { error: 'File ID is required' }
    if (!z.string().uuid().safeParse(fileId).success) return { error: 'Invalid file ID' }

    const supabase = await createClient()

    // Fetch the file record to get storage_path
    const { data: file, error: fetchError } = await supabase
      .from('expense_files')
      .select('id, storage_path, expense_id')
      .eq('id', fileId)
      .single()

    if (fetchError || !file) {
      return { error: 'File not found' }
    }

    // Delete the DB record first. If that fails the file is still listed and still opens; deleting
    // the stored file first would leave a listed receipt that no longer opens.
    const { error: deleteError } = await supabase
      .from('expense_files')
      .delete()
      .eq('id', fileId)

    if (deleteError) {
      logger.error('Failed to delete expense file record', {
        error: deleteError as unknown as Error,
      })
      return { error: 'Failed to delete file record' }
    }

    // Then the stored file. A failure here only leaves an unlisted object behind.
    const { error: storageError } = await supabase.storage
      .from(EXPENSE_RECEIPTS_BUCKET)
      .remove([file.storage_path])

    if (storageError) {
      logger.error('Failed to delete expense file from storage', {
        error: storageError as unknown as Error,
        metadata: { file_id: fileId, path: file.storage_path },
      })
    }

    await logAuditEvent({
      user_id: userId,
      operation_type: 'delete',
      resource_type: 'expense_file',
      resource_id: fileId,
      operation_status: 'success',
      additional_info: { expense_id: file.expense_id },
    })

    revalidateExpensePaths()
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to delete file'
    return { error: message }
  }
}

/**
 * Fetch file metadata + signed URLs for a given expense.
 * Never accepts raw storage_path from the client — resolves by
 * expense_files.id after verifying permissions.
 */
export async function getExpenseFiles(
  expenseId: string
): Promise<{ success: boolean; data?: ExpenseFile[]; error?: string }> {
  try {
    await requireExpensePermission('view')
    if (!expenseId) return { success: false, error: 'Expense ID is required' }
    if (!expenseIdSchema.safeParse(expenseId).success) return { success: false, error: 'Invalid expense ID' }

    const supabase = await createClient()

    const { data: files, error } = await supabase
      .from('expense_files')
      .select('*')
      .eq('expense_id', expenseId)
      .order('uploaded_at', { ascending: true })

    if (error) {
      logger.error('Failed to fetch expense files', { error: error as unknown as Error })
      return { success: false, error: 'Failed to fetch files' }
    }

    if (!files || files.length === 0) {
      return { success: true, data: [] }
    }

    // Generate signed URLs (valid for 1 hour)
    const filesWithUrls: ExpenseFile[] = await Promise.all(
      files.map(async (file) => {
        const { data: urlData } = await supabase.storage
          .from(EXPENSE_RECEIPTS_BUCKET)
          .createSignedUrl(file.storage_path, 3600)

        return {
          id: file.id,
          expense_id: file.expense_id,
          storage_path: file.storage_path,
          file_name: file.file_name,
          mime_type: file.mime_type,
          file_size_bytes: file.file_size_bytes,
          uploaded_by: file.uploaded_by,
          uploaded_at: file.uploaded_at,
          signed_url: urlData?.signedUrl ?? undefined,
        }
      })
    )

    return { success: true, data: filesWithUrls }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to fetch files'
    return { success: false, error: message }
  }
}

// ---------------------------------------------------------------------------
// INSIGHTS
// ---------------------------------------------------------------------------

/**
 * Fetch expense data aggregated by period for insights charts,
 * plus a breakdown by company.
 */
export async function getExpenseInsights(
  granularity: ExpenseGranularity = 'monthly'
): Promise<{ success: boolean; data?: ExpenseInsightsData; error?: string }> {
  try {
    await requireExpensePermission('view')
    const supabase = await createClient()

    // Every expense, read in pages: an unpaged select stops silently at 1,000 rows. `id` breaks
    // ties between expenses on the same date so pages neither overlap nor skip.
    let data: Array<{
      expense_date: string
      amount: number | string
      vat_applicable: boolean
      vat_amount: number | string
      company_ref: string
    }>
    try {
      data = await fetchAllRows(
        (from, to) =>
          supabase
            .from('expenses')
            .select('expense_date, amount, vat_applicable, vat_amount, company_ref')
            .order('expense_date', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
        { label: 'expense insights' }
      )
    } catch (error) {
      logger.error('Failed to fetch expense insights', {
        error: error instanceof Error ? error : new Error(String(error)),
      })
      return { success: false, error: 'Failed to fetch expense insights' }
    }

    if (!data || data.length === 0) {
      return {
        success: true,
        data: {
          bars: [],
          totals: { totalAmount: 0, totalVat: 0, count: 0 },
          byCompany: [],
        },
      }
    }

    // Group by period
    const buckets = new Map<string, { label: string; periodStart: string; amount: number; vatAmount: number }>()

    for (const row of data) {
      const dateStr = row.expense_date as string
      const [y, m] = dateStr.split('-').map(Number)
      let key: string
      let label: string
      let periodStart: string

      if (granularity === 'annually') {
        key = `${y}`
        label = `${y}`
        periodStart = `${y}-01-01`
      } else if (granularity === 'quarterly') {
        const q = Math.ceil(m / 3)
        const qStart = (q - 1) * 3 + 1
        key = `${y}-Q${q}`
        label = `Q${q} ${y}`
        periodStart = `${y}-${String(qStart).padStart(2, '0')}-01`
      } else {
        // monthly (default) and 'all' both show monthly bars
        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
        key = `${y}-${String(m).padStart(2, '0')}`
        label = `${monthNames[m - 1]} ${y}`
        periodStart = `${y}-${String(m).padStart(2, '0')}-01`
      }

      const amt = Number(row.amount)
      const vat = row.vat_applicable ? Number(row.vat_amount) : 0

      const existing = buckets.get(key)
      if (existing) {
        existing.amount += amt
        existing.vatAmount += vat
      } else {
        buckets.set(key, { label, periodStart, amount: amt, vatAmount: vat })
      }
    }

    const bars: ExpenseInsightBar[] = Array.from(buckets.values()).sort(
      (a, b) => a.periodStart.localeCompare(b.periodStart)
    )

    // Group by company
    const companyMap = new Map<string, { totalAmount: number; totalVat: number; count: number }>()
    for (const row of data) {
      const ref = (row.company_ref as string).trim()
      const existing = companyMap.get(ref)
      const amt = Number(row.amount)
      const vat = row.vat_applicable ? Number(row.vat_amount) : 0
      if (existing) {
        existing.totalAmount += amt
        existing.totalVat += vat
        existing.count += 1
      } else {
        companyMap.set(ref, { totalAmount: amt, totalVat: vat, count: 1 })
      }
    }

    const byCompany: ExpenseCompanyBreakdown[] = Array.from(companyMap.entries())
      .map(([companyRef, vals]) => ({ companyRef, ...vals }))
      .sort((a, b) => b.totalAmount - a.totalAmount)

    const totals = {
      totalAmount: data.reduce((sum, row) => sum + Number(row.amount), 0),
      totalVat: data.reduce((sum, row) => sum + (row.vat_applicable ? Number(row.vat_amount) : 0), 0),
      count: data.length,
    }

    return { success: true, data: { bars, totals, byCompany } }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to fetch expense insights'
    return { success: false, error: message }
  }
}
