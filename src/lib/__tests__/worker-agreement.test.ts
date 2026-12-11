import { describe, it, expect } from 'vitest'
import { generateWorkerAgreementHTML } from '@/lib/worker-agreement-template'
import { applyWorkerAgreementSigningSlots } from '@/lib/signing/documents/worker-agreement-slots'
import {
  computeAgeAt,
  deriveInitials,
  deriveFullName,
  assembleWorkerAgreementData,
  type WorkerAgreementInput,
} from '@/lib/worker-agreement'

const baseInput: WorkerAgreementInput = {
  firstName: 'Alex',
  lastName: 'Taylor',
  address: '12 High Street, Staines',
  postCode: 'TW19 6AQ',
  dateOfBirth: '1990-01-01',
  jobTitle: 'Bar staff',
  employmentStartDate: '2026-08-01',
  agreementDate: '2026-07-12',
  hourlyRate: 11.44,
  nmwBandLabel: '23+',
  managerName: 'Peter Pitcher',
  managerEmail: 'peter@orangejelly.co.uk',
  email: 'alex@example.com',
  isKeyholder: false,
  logoUrl: 'data:image/png;base64,LOGO',
}

describe('computeAgeAt', () => {
  it('should return whole-year age on the given date', () => {
    expect(computeAgeAt('2008-07-12', '2026-07-12')).toBe(18)
  })

  it('should return 17 the day before the 18th birthday', () => {
    expect(computeAgeAt('2008-07-13', '2026-07-12')).toBe(17)
  })

  it('should return null when date of birth is missing', () => {
    expect(computeAgeAt(null, '2026-07-12')).toBeNull()
  })

  it('should return null when date of birth is unparseable', () => {
    expect(computeAgeAt('not-a-date', '2026-07-12')).toBeNull()
  })
})

describe('deriveInitials', () => {
  it('should build uppercase initials from first and last name', () => {
    expect(deriveInitials('peter', 'pitcher')).toBe('PP')
  })

  it('should cope with a missing part', () => {
    expect(deriveInitials('Alex', null)).toBe('A')
    expect(deriveInitials(null, null)).toBe('')
  })
})

describe('deriveFullName', () => {
  it('should join present parts and drop missing ones', () => {
    expect(deriveFullName('Alex', 'Taylor')).toBe('Alex Taylor')
    expect(deriveFullName('Alex', null)).toBe('Alex')
    expect(deriveFullName(null, null)).toBe('')
  })
})

describe('assembleWorkerAgreementData', () => {
  it('should merge an adult worker without the Young Worker Schedule', () => {
    const data = assembleWorkerAgreementData(baseInput)
    expect(data.workerName).toBe('Alex Taylor')
    expect(data.initials).toBe('AT')
    expect(data.workerAddress).toBe('12 High Street, Staines, TW19 6AQ')
    expect(data.hourlyRate).toBe('£11.44')
    expect(data.nmwBand).toBe('23+')
    expect(data.youngWorker).toBe('No')
    expect(data.includeYoungWorkerSchedule).toBe(false)
    expect(data.dobLine).toContain('(18+)')
    expect(data.year).toBe('2026')
    expect(data.managerEmail).toBe('peter@orangejelly.co.uk')
  })

  it('should include the Young Worker Schedule for a 17 year old', () => {
    const data = assembleWorkerAgreementData({ ...baseInput, dateOfBirth: '2009-01-01' })
    expect(data.youngWorker).toBe('Yes')
    expect(data.includeYoungWorkerSchedule).toBe(true)
    expect(data.dobLine).toContain('(16–17)')
  })

  it('should treat exactly 18 on the agreement date as 18+ (schedule omitted)', () => {
    const data = assembleWorkerAgreementData({ ...baseInput, dateOfBirth: '2008-07-12' })
    expect(data.includeYoungWorkerSchedule).toBe(false)
    expect(data.youngWorker).toBe('No')
  })

  it('should include the schedule the day before the 18th birthday', () => {
    const data = assembleWorkerAgreementData({ ...baseInput, dateOfBirth: '2008-07-13' })
    expect(data.includeYoungWorkerSchedule).toBe(true)
  })

  it('should treat a missing date of birth as 18+ with a blank age line', () => {
    const data = assembleWorkerAgreementData({ ...baseInput, dateOfBirth: null })
    expect(data.includeYoungWorkerSchedule).toBe(false)
    expect(data.youngWorker).toBe('No')
    expect(data.dobLine).toBe('')
  })

  it('should leave the hourly rate blank when no rate is resolved', () => {
    const data = assembleWorkerAgreementData({ ...baseInput, hourlyRate: null })
    expect(data.hourlyRate).toBe('')
  })

  it('should build the address from post code alone when no address line exists', () => {
    const data = assembleWorkerAgreementData({ ...baseInput, address: null })
    expect(data.workerAddress).toBe('TW19 6AQ')
  })
})

describe('assembleWorkerAgreementData: email and keyholder', () => {
  it('should carry the trimmed email and the keyholder flag', () => {
    const data = assembleWorkerAgreementData({ ...baseInput, email: '  alex@example.com ', isKeyholder: true })
    expect(data.workerEmail).toBe('alex@example.com')
    expect(data.isKeyholder).toBe(true)
  })

  it('should leave the email blank when there is none', () => {
    expect(assembleWorkerAgreementData({ ...baseInput, email: null }).workerEmail).toBe('')
  })
})

describe('generateWorkerAgreementHTML (11 December 2026 wording)', () => {
  const html = (over: Partial<WorkerAgreementInput> = {}): string =>
    generateWorkerAgreementHTML(assembleWorkerAgreementData({ ...baseInput, ...over }))
  const under18 = { dateOfBirth: '2009-01-01' }
  const row = (page: string, label: string): string => {
    const m = page.match(new RegExp(`<th>${label}</th><td>(.*?)</td>`))
    if (!m) throw new Error(`row not found: ${label}`)
    return m[1]
  }

  it('should contain no em dash', () => {
    expect(html()).not.toContain(String.fromCharCode(0x2014))
    expect(html(under18)).not.toContain(String.fromCharCode(0x2014))
  })

  it('should carry the new clause wording', () => {
    const page = html()
    expect(page).toContain('worker status under section 230(3)(b) of the Employment Rights Act 1996')
    expect(page).toContain('You have until 14 days (two weeks) before a shift starts to decline it.')
    expect(page).toContain('it is automatically treated as accepted and becomes a confirmed shift')
    expect(page).toContain('Our ideas are confidential.')
    expect(page).toContain('for six months afterwards, do not use our information')
    expect(page).toContain('Where it is reasonably needed to keep the premises secure, this includes changing the affected locks')
    expect(page).toContain('registered office c/o Asml Tax &amp; Accounting Ltd')
    expect(page).toContain('Registered in England &amp; Wales no. 10537179')
  })

  it('should not carry the retired wording', () => {
    const page = html()
    expect(page).not.toContain('three-mile')
    expect(page).not.toContain('Document A')
    expect(page).not.toContain('Document B')
    expect(page).not.toContain('£100 per incident')
  })

  it('should show the worker email in Schedule 1, and a blank line when there is none', () => {
    expect(row(html(), 'Email for written notices')).toBe('alex@example.com')
    expect(row(html({ email: null }), 'Email for written notices')).toContain('class="fill"')
  })

  it('should tick the keyholder row for a keyholder only', () => {
    expect(row(html({ isKeyholder: true }), 'Keyholder appointment')).toBe(
      '&#9744; Not appointed<br>&#9746; Appointed under a separate keyholder agreement'
    )
    expect(row(html({ isKeyholder: false }), 'Keyholder appointment')).toBe(
      '&#9746; Not appointed<br>&#9744; Appointed under a separate keyholder agreement'
    )
  })

  it('should tick clause 8.2 and not 8.3', () => {
    expect(row(html(), 'Holiday method')).toBe(
      '&#9746; Clause 8.2, qualifying irregular-hours or part-year worker<br>&#9744; Clause 8.3, paid when holiday is taken'
    )
  })

  it('should show the young-worker row and Schedule 2 only for under 18s', () => {
    const adult = html()
    const young = html(under18)
    expect(row(adult, 'Young-worker schedule')).toContain('&#9744; Applies and enclosed')
    expect(row(adult, 'Young-worker schedule')).toContain('&#9746; Not applicable')
    expect(adult).not.toContain('Young Worker Schedule</h2>')
    expect(adult).not.toContain('Parent / guardian name')
    expect(row(young, 'Young-worker schedule')).toContain('&#9746; Applies and enclosed')
    expect(row(young, 'Young-worker schedule')).toContain('&#9744; Not applicable')
    expect(young).toContain('Young Worker Schedule</h2>')
    expect(young).toContain('These limits cannot be averaged and you cannot opt out of them.')
    expect(young).not.toContain('Internal use')
  })

  it('should number every sheet and keep the total right', () => {
    for (const page of [html(), html(under18)]) {
      const sheets = page.match(/<section class="sheet"/g)?.length ?? 0
      const numbers = [...page.matchAll(/<b class="pageno">(\d+)<\/b> of <b class="pagetot">(\d+)<\/b>/g)]
      expect(numbers).toHaveLength(sheets)
      numbers.forEach((m, i) => {
        expect(Number(m[1])).toBe(i + 1)
        expect(Number(m[2])).toBe(sheets)
      })
      expect(page.split('Registered in England &amp; Wales no. 10537179').length - 1).toBeGreaterThanOrEqual(sheets)
    }
  })

  it('should take the signature slots cleanly for an adult and for an under 18', () => {
    const adult = applyWorkerAgreementSigningSlots(html(), { includesYoungWorkerSchedule: false })
    expect(Object.keys(adult.slots)).toHaveLength(2)
    const young = applyWorkerAgreementSigningSlots(html(under18), { includesYoungWorkerSchedule: true })
    expect(Object.keys(young.slots)).toHaveLength(3)
  })
})
