import { escapeCsvCell } from '@/lib/receipts/export/csv-helpers'

/** The fields of an application row the CSV export reads. */
export type RecruitmentCsvApplication = {
  candidate?: {
    first_name?: string | null
    last_name?: string | null
    email?: string | null
    phone?: string | null
    phone_e164?: string | null
  } | null
  job_posting?: { title?: string | null } | null
  ai_score?: number | string | null
  ai_recommendation?: string | null
  status?: string | null
  created_at?: string | null
}

/**
 * One quoted CSV cell. Text is made safe to open in a spreadsheet first (a value starting with
 * =, +, - or @ is prefixed with a tab, so a candidate cannot plant a formula), then quoted.
 */
export function recruitmentCsvCell(value: unknown): string {
  const text = value == null ? '' : typeof value === 'string' ? escapeCsvCell(value) : String(value)
  return `"${text.replace(/"/g, '""')}"`
}

export function applicationsToCsv(applications: readonly RecruitmentCsvApplication[]): string {
  const headers = ['candidate', 'email', 'phone', 'role', 'score', 'recommendation', 'status', 'applied_at']
  const rows = applications.map(application => [
    [application.candidate?.first_name, application.candidate?.last_name].filter(Boolean).join(' '),
    application.candidate?.email,
    application.candidate?.phone_e164 || application.candidate?.phone,
    application.job_posting?.title,
    application.ai_score,
    application.ai_recommendation,
    application.status,
    application.created_at,
  ])

  return [
    headers.map(recruitmentCsvCell).join(','),
    ...rows.map(row => row.map(recruitmentCsvCell).join(',')),
  ].join('\n')
}
