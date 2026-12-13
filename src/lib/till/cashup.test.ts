import { describe, expect, it } from 'vitest'
import { SYSTEM_USER_ID } from '@/lib/system-user'
import {
  ALREADY_EXISTS_MESSAGE,
  penceToPoundsText,
  putAnswer,
  readAnswer,
  refusalDetails,
  refusalFromRpcError,
  tillCashupBodySchema,
  toRpcArgs,
  validateSessionDate,
  validationDetails,
  writeDecision,
  type ExistingCashup,
} from '@/lib/till/cashup'
import { FIXTURE_SESSION_ID, FIXTURE_SITE_ID, tillCashupBody } from '../../../tests/fixtures/tillCashup'

function parse(mutate: (body: Record<string, any>) => void) {
  const body = tillCashupBody() as Record<string, any>
  mutate(body)
  return tillCashupBodySchema.safeParse(body)
}

function fieldsOf(result: ReturnType<typeof parse>): string[] {
  return result.success ? [] : validationDetails(result.error).map((detail) => detail.field)
}

describe('tillCashupBodySchema', () => {
  it('parses the fixture of section 15.6', () => {
    const result = tillCashupBodySchema.safeParse(tillCashupBody())
    expect(result.success).toBe(true)
  })

  it('drops an unknown top-level key instead of refusing it', () => {
    const result = parse((body) => {
      body.report_figures = { anything: 1 }
    })
    expect(result.success).toBe(true)
    expect(result.success && 'report_figures' in result.data).toBe(false)
  })

  it('gives a service charge of 0 when it is absent, and keeps one that is sent', () => {
    const absent = tillCashupBodySchema.parse(tillCashupBody())
    expect(absent.service_charge_pence).toBe(0)
    const sent = parse((body) => {
      body.service_charge_pence = 4500
    })
    expect(sent.success && sent.data.service_charge_pence).toBe(4500)
  })

  it('refuses a negative or fractional service charge', () => {
    expect(fieldsOf(parse((body) => (body.service_charge_pence = -1)))).toContain('service_charge_pence')
    expect(fieldsOf(parse((body) => (body.service_charge_pence = 1.5)))).toContain('service_charge_pence')
  })

  it('needs exactly one CASH and one CARD', () => {
    expect(fieldsOf(parse((body) => body.payment_breakdowns.pop()))).toContain('payment_breakdowns')
    expect(
      fieldsOf(
        parse((body) => {
          body.payment_breakdowns[1].payment_type_code = 'CASH'
        }),
      ),
    ).toContain('payment_breakdowns')
    expect(
      fieldsOf(
        parse((body) => {
          body.payment_breakdowns[1].payment_type_code = 'STRIPE'
        }),
      ),
    ).toContain('payment_breakdowns.1.payment_type_code')
  })

  it('accepts one optional ONLINE row beside the CASH and CARD rows (A18), and passes it to the RPC as its own line', () => {
    const online = {
      payment_type_code: 'ONLINE',
      payment_type_label: 'Online',
      expected_amount_pence: 2350,
      counted_amount_pence: 2350,
    }
    const result = parse((body) => body.payment_breakdowns.push(online))
    expect(result.success).toBe(true)
    if (!result.success) return
    const args = toRpcArgs(result.data, { existingId: null, siteId: FIXTURE_SITE_ID, sessionDate: '2027-01-14' }) as {
      p_payment_breakdowns: Array<{ payment_type_code: string; counted_amount: string }>
    }
    expect(args.p_payment_breakdowns.map((row) => row.payment_type_code)).toEqual(['CASH', 'CARD', 'ONLINE'])
    expect(args.p_payment_breakdowns[2].counted_amount).toBe('23.50')
  })

  it('refuses a second ONLINE row, and ONLINE standing in for CASH or CARD', () => {
    const online = { payment_type_code: 'ONLINE', payment_type_label: 'Online', expected_amount_pence: 1, counted_amount_pence: 1 }
    expect(fieldsOf(parse((body) => body.payment_breakdowns.push(online, { ...online })))).toContain('payment_breakdowns')
    expect(
      fieldsOf(
        parse((body) => {
          body.payment_breakdowns[1] = online
        }),
      ),
    ).toContain('payment_breakdowns')
  })

  it('needs each sales category exactly once, and accepts a negative sales amount (a day of net refunds, LA18 A2)', () => {
    expect(fieldsOf(parse((body) => body.sales_breakdowns.pop()))).toContain('sales_breakdowns')
    expect(
      fieldsOf(
        parse((body) => {
          body.sales_breakdowns[2].sales_category = 'food_sales'
        }),
      ),
    ).toContain('sales_breakdowns')
    const negative = parse((body) => {
      body.sales_breakdowns[2].amount_pence = -500
    })
    expect(negative.success).toBe(true)
    expect(fieldsOf(parse((body) => (body.sales_breakdowns[2].amount_pence = -0.5)))).toEqual(['sales_breakdowns.2.amount_pence'])
  })

  it('refuses a denomination that is not one of the twelve, and a negative or fractional quantity', () => {
    expect(
      fieldsOf(
        parse((body) => {
          body.cash_counts[1].denomination_pence = 25
        }),
      ),
    ).toContain('cash_counts.1.denomination_pence')
    expect(
      fieldsOf(
        parse((body) => {
          body.cash_counts[1].quantity = -1
        }),
      ),
    ).toContain('cash_counts.1.quantity')
    expect(
      fieldsOf(
        parse((body) => {
          body.cash_counts[1].quantity = 1.5
        }),
      ),
    ).toContain('cash_counts.1.quantity')
  })

  it('refuses a denomination sent twice', () => {
    expect(fieldsOf(parse((body) => body.cash_counts.push({ denomination_pence: 1, quantity: 0 })))).toContain('cash_counts')
  })

  it('checks the count less the float against the CASH counted amount, to the penny', () => {
    // The fixture: 60000 less 10000 is 50000.
    expect(tillCashupBodySchema.safeParse(tillCashupBody()).success).toBe(true)
    const oneOut = parse((body) => {
      body.payment_breakdowns[0].counted_amount_pence = 50001
    })
    expect(fieldsOf(oneOut)).toEqual(['cash_counts'])
    const floatOut = parse((body) => {
      body.float_pence = 9999
    })
    expect(fieldsOf(floatOut)).toEqual(['cash_counts'])
  })

  it('names the failing fields and never echoes a value', () => {
    const result = parse((body) => {
      body.close_no = 0
      body.closed_by_employee_id = 'secret-looking-value'
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const details = validationDetails(result.error)
      expect(details.map((detail) => detail.field).sort()).toEqual(['close_no', 'closed_by_employee_id'])
      expect(JSON.stringify(details)).not.toContain('secret-looking-value')
    }
  })

  it('needs the required fields', () => {
    for (const field of ['status', 'till_reference', 'close_no', 'closed_by_employee_id', 'float_pence', 'payment_breakdowns', 'cash_counts', 'sales_breakdowns']) {
      expect(fieldsOf(parse((body) => delete body[field]))).toContain(field)
    }
  })

  it('accepts notes as absent, null or text', () => {
    expect(parse((body) => delete body.notes).success).toBe(true)
    expect(parse((body) => (body.notes = null)).success).toBe(true)
  })
})

describe('validateSessionDate', () => {
  it('accepts a real date up to and including today', () => {
    expect(validateSessionDate('2027-02-15', '2027-02-15')).toBeNull()
    expect(validateSessionDate('2027-02-14', '2027-02-15')).toBeNull()
  })

  it('refuses a future date and a date that is not real', () => {
    expect(validateSessionDate('2027-02-16', '2027-02-15')).toEqual({ field: 'session_date', message: 'is in the future' })
    expect(validateSessionDate('2027-02-30', '2027-02-15')).toEqual({ field: 'session_date', message: 'not a real date' })
    expect(validateSessionDate('15-02-2027', '2027-02-15')).toEqual({ field: 'session_date', message: 'not a real date' })
  })
})

describe('penceToPoundsText', () => {
  it.each([
    [50150, '501.50'],
    [0, '0.00'],
    [1, '0.01'],
    [-5, '-0.05'],
    [277510, '2775.10'],
    [-12345, '-123.45'],
  ])('%i pence is %s', (value, expected) => {
    expect(penceToPoundsText(value)).toBe(expected)
  })
})

describe('toRpcArgs', () => {
  const ids = { existingId: null, siteId: FIXTURE_SITE_ID, sessionDate: '2026-11-28' }
  const body = tillCashupBodySchema.parse(tillCashupBody())
  const args = toRpcArgs(body, ids) as Record<string, any>

  it('drops rows with quantity 0 and sends pounds text everywhere', () => {
    expect(args.p_cash_counts).toHaveLength(11)
    expect(args.p_cash_counts[0]).toEqual({ denomination: '20.00', quantity: 12, total_amount: '240.00' })
    expect(args.p_cash_counts.at(-1)).toEqual({ denomination: '0.01', quantity: 10, total_amount: '0.10' })
    expect(args.p_payment_breakdowns[0]).toEqual({
      payment_type_code: 'CASH',
      payment_type_label: 'Cash',
      expected_amount: '501.50',
      counted_amount: '500.00',
    })
    expect(args.p_sales_breakdowns).toEqual([
      { sales_category: 'drinks_sales', amount: '2339.60' },
      { sales_category: 'food_sales', amount: '940.00' },
      { sales_category: 'other_sales', amount: '17.00' },
    ])
    expect(args.p_till_float_amount).toBe('100.00')
    expect(args.p_till_service_charge_amount).toBe('0.00')
  })

  it('carries the till fields and attributes the write to the system user', () => {
    expect(args.p_user_id).toBe(SYSTEM_USER_ID)
    expect(args.p_existing_id).toBeNull()
    expect(args.p_site_id).toBe(FIXTURE_SITE_ID)
    expect(args.p_session_date).toBe('2026-11-28')
    expect(args.p_status).toBe('submitted')
    expect(args.p_notes).toBe('Fixture note')
    expect(args.p_till_reference).toBe('c0de0000-0000-4000-8000-000000000006')
    expect(args.p_till_close_no).toBe(1)
    expect(args.p_till_closed_by_employee_id).toBe('5c1e0000-0000-4000-8000-000000000003')
  })

  it('passes the id to replace, and a service charge in pounds', () => {
    const withCharge = tillCashupBodySchema.parse({ ...tillCashupBody(), service_charge_pence: 4505 })
    const replace = toRpcArgs(withCharge, { ...ids, existingId: FIXTURE_SESSION_ID }) as Record<string, any>
    expect(replace.p_existing_id).toBe(FIXTURE_SESSION_ID)
    expect(replace.p_till_service_charge_amount).toBe('45.05')
  })
})

describe('writeDecision', () => {
  const row = (over: Partial<ExistingCashup> = {}): ExistingCashup => ({
    id: FIXTURE_SESSION_ID,
    status: 'submitted',
    source: 'oj_epos',
    voided_at: null,
    ...over,
  })

  it('creates when nothing exists', () => {
    expect(writeDecision(null)).toEqual({ action: 'create' })
  })

  it('replaces a till-sent draft or submitted row that is not voided', () => {
    expect(writeDecision(row({ status: 'submitted' }))).toEqual({ action: 'replace', sessionId: FIXTURE_SESSION_ID })
    expect(writeDecision(row({ status: 'draft' }))).toEqual({ action: 'replace', sessionId: FIXTURE_SESSION_ID })
  })

  it('refuses a hand entry, an approved row, a locked row and a voided row', () => {
    expect(writeDecision(row({ source: 'manual' }))).toMatchObject({ action: 'refuse', reason: 'manual_session', source: 'manual' })
    expect(writeDecision(row({ status: 'approved' }))).toMatchObject({ action: 'refuse', reason: 'approved' })
    expect(writeDecision(row({ status: 'locked' }))).toMatchObject({ action: 'refuse', reason: 'locked' })
    expect(writeDecision(row({ voided_at: '2026-11-29T10:00:00Z' }))).toMatchObject({ action: 'refuse', reason: 'voided' })
  })

  it('reads a missing source as a hand entry', () => {
    expect(writeDecision(row({ source: null }))).toMatchObject({ action: 'refuse', reason: 'manual_session', source: 'manual' })
  })

  it('lets voided win over every other reason, and manual win over approved and locked', () => {
    const voided = '2026-11-29T10:00:00Z'
    expect(writeDecision(row({ voided_at: voided, source: 'manual', status: 'locked' }))).toMatchObject({ reason: 'voided' })
    expect(writeDecision(row({ voided_at: voided, status: 'approved' }))).toMatchObject({ reason: 'voided' })
    expect(writeDecision(row({ source: 'manual', status: 'approved' }))).toMatchObject({ reason: 'manual_session' })
    expect(writeDecision(row({ source: 'manual', status: 'locked' }))).toMatchObject({ reason: 'manual_session' })
  })

  it('carries status, source and session id into the 409 details', () => {
    const decision = writeDecision(row({ status: 'locked' }))
    expect(decision.action).toBe('refuse')
    if (decision.action === 'refuse') {
      expect(refusalDetails(decision)).toEqual({
        reason: 'locked',
        status: 'locked',
        source: 'oj_epos',
        session_id: FIXTURE_SESSION_ID,
      })
    }
  })
})

describe('refusalFromRpcError', () => {
  it('recognises the race message', () => {
    expect(refusalFromRpcError({ message: ALREADY_EXISTS_MESSAGE, code: 'P0001' })).toEqual({ kind: 'race' })
  })

  it.each(['voided', 'manual_session', 'approved', 'locked'])('recognises TILL_CASHUP_NOT_WRITABLE:%s', (reason) => {
    expect(refusalFromRpcError({ message: `TILL_CASHUP_NOT_WRITABLE:${reason}` })).toEqual({ kind: 'not_writable', reason })
  })

  it('answers null for any other error', () => {
    expect(refusalFromRpcError({ message: 'connection reset' })).toBeNull()
    expect(refusalFromRpcError({ message: 'TILL_CASHUP_NOT_WRITABLE:something_else' })).toBeNull()
    expect(refusalFromRpcError(null)).toBeNull()
    expect(refusalFromRpcError('plain text')).toBeNull()
  })
})

describe('answers', () => {
  it('builds the PUT answer', () => {
    expect(putAnswer({ sessionId: FIXTURE_SESSION_ID, siteId: FIXTURE_SITE_ID, sessionDate: '2026-11-28', status: 'submitted', replaced: false })).toEqual({
      session_id: FIXTURE_SESSION_ID,
      site_id: FIXTURE_SITE_ID,
      session_date: '2026-11-28',
      status: 'submitted',
      source: 'oj_epos',
      replaced: false,
    })
  })

  it('builds the GET answers', () => {
    expect(readAnswer('2026-11-28', null, (value) => value)).toEqual({ exists: false, session_date: '2026-11-28' })
    expect(
      readAnswer(
        '2026-11-28',
        { id: FIXTURE_SESSION_ID, status: 'submitted', source: 'oj_epos', voided_at: '2026-11-29T01:00:00+00:00', till_reference: 'ref', updated_at: '2026-11-29T01:30:00+00:00' },
        (value) => (value ? new Date(value).toISOString() : null),
      ),
    ).toEqual({
      exists: true,
      session_id: FIXTURE_SESSION_ID,
      session_date: '2026-11-28',
      status: 'submitted',
      source: 'oj_epos',
      voided: true,
      till_reference: 'ref',
      updated_at: '2026-11-29T01:30:00.000Z',
    })
  })
})
