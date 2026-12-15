import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Feedback left through a booking's own review link names that booking even when the guest gave no
 * details, so a data request has to find it through the booking and an erasure has to untie it.
 * Read from the source, like the other checks here (gdprBookingContactEmail.test.ts).
 */
const source = readFileSync(join(process.cwd(), 'src/services/gdpr.ts'), 'utf8')

describe('GDPR covers feedback tied to a booking', () => {
  it.each(['table_booking_id', 'event_booking_id', 'private_booking_id'])('finds and clears feedback by %s', (column) => {
    expect(source).toMatch(new RegExp(`fetchRowsByIdentity\\(adminClient, 'review_feedback', identity, \\{\\s*idColumn: '${column}'`))
    const start = source.indexOf("await scrub('reviewFeedback'")
    expect(source.slice(start, source.indexOf('}, ', start))).toContain(`${column}: null`)
  })

  it('returns those rows with the rest of the feedback', () => {
    expect(source).toContain('mergeRowsById([reviewFeedback, tableFeedback, eventFeedback, privateFeedback])')
  })
})
