import { it, expect } from 'vitest'

// The recruitment dashboard reads explicit columns from each table. A name that is not a real
// column is a 400 from PostgREST, which takes the whole page down, so check them all here.
import { readFileSync } from 'node:fs'
import { publicSchemaColumns } from '../helpers/generatedSchema'
it('names only columns the recruitment tables have, so PostgREST does not 400 the dashboard', () => {
  const schema = publicSchemaColumns()
  const src = readFileSync('src/services/recruitment.ts', 'utf8')
  const map: Record<string, string> = {
    RECRUITMENT_POSTING_LIST_COLUMNS: 'recruitment_job_postings',
    RECRUITMENT_APPLICATION_LIST_COLUMNS: 'recruitment_applications',
    RECRUITMENT_APPLICATION_POSTING_EMBED_COLUMNS: 'recruitment_job_postings',
    RECRUITMENT_SLOT_LIST_COLUMNS: 'recruitment_appointment_slots',
    RECRUITMENT_APPOINTMENT_LIST_COLUMNS: 'recruitment_candidate_appointments',
    RECRUITMENT_SCORECARD_LIST_COLUMNS: 'recruitment_interview_scorecards',
    RECRUITMENT_TEMPLATE_LIST_COLUMNS: 'recruitment_email_templates',
    RECRUITMENT_STATUS_EVENT_LIST_COLUMNS: 'recruitment_application_status_events',
    RECRUITMENT_COMMUNICATION_LIST_COLUMNS: 'recruitment_communications',
  }
  const missing: string[] = []
  for (const [name, table] of Object.entries(map)) {
    const m = src.match(new RegExp(`const ${name} =\\s*'([^']+)'`))
    expect(m).not.toBeNull()
    for (const c of m![1].split(',').map(x => x.trim())) if (!schema.get(table)?.has(c)) missing.push(`${table}.${c}`)
  }
  expect(missing).toEqual([])
})
