import fs from 'node:fs'
import path from 'node:path'

describe('events actions fail-open regression guards', () => {
  it.each([
    'src/app/actions/events.ts',
    'src/app/actions/event-bookings-staff.ts',
    'src/app/actions/event-booking-payments.ts',
    'src/app/actions/event-booking-transfer.ts',
    'src/app/actions/event-booking-tickets.ts',
  ])('does not allow direct console logging in %s (prefer structured logger)', (file) => {
    const filePath = path.resolve(process.cwd(), file)
    const content = fs.readFileSync(filePath, 'utf8')

    expect(content).not.toMatch(/\bconsole\.(debug|info|log|warn|error)\b/)
  })
})

