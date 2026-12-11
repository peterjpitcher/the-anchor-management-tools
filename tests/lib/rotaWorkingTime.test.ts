import { describe, expect, it, vi } from 'vitest';
import { getWorkingTimeWarnings, type WorkingTimeShift } from '@/lib/rota/working-time';
import { getRotaWorkingTimeCheck } from '@/lib/rota/working-time-query';

const WEEK = '2026-12-07'; // Monday
const YOUNG_DOB = '2009-06-01'; // 17
const ADULT_DOB = '1990-01-01';

let nextId = 0;
function shift(
  date: string,
  start: string,
  end: string,
  extra: Partial<WorkingTimeShift> = {},
): WorkingTimeShift {
  nextId += 1;
  return {
    id: `s${nextId}`,
    employee_id: 'e1',
    shift_date: date,
    start_time: start,
    end_time: end,
    unpaid_break_minutes: 0,
    is_overnight: false,
    is_open_shift: false,
    status: 'scheduled',
    ...extra,
  };
}

function codes(shifts: WorkingTimeShift[], dob: string | null, weekStart = WEEK): string[] {
  return getWorkingTimeWarnings({ shifts, datesOfBirth: new Map([['e1', dob]]), weekStart }).map(w => w.code);
}

describe('young worker rules', () => {
  it('warns over 8 hours in a day but not at 8', () => {
    expect(codes([shift('2026-12-07', '09:00', '17:30', { unpaid_break_minutes: 30 })], YOUNG_DOB)).toEqual([]);
    expect(codes([shift('2026-12-07', '09:00', '18:00', { unpaid_break_minutes: 30 })], YOUNG_DOB)).toEqual([
      'young_daily_hours',
    ]);
  });

  it('adds split shifts together for the day, without calling the gap short rest', () => {
    expect(codes([shift('2026-12-07', '09:00', '13:30'), shift('2026-12-07', '17:00', '21:00')], YOUNG_DOB)).toEqual([
      'young_daily_hours',
    ]);
  });

  it('warns over 40 hours in the week, not at 40', () => {
    const week = ['07', '08', '09', '10', '11'].map(d =>
      shift(`2026-12-${d}`, '09:00', '17:30', { unpaid_break_minutes: 30 }),
    );
    expect(codes(week, YOUNG_DOB)).toEqual([]);
    expect(codes([...week, shift('2026-12-12', '10:00', '12:00')], YOUNG_DOB)).toEqual(['young_weekly_hours']);
  });

  it('does not count the neighbouring days towards the week', () => {
    const week = ['07', '08', '09', '10', '11'].map(d =>
      shift(`2026-12-${d}`, '09:00', '17:30', { unpaid_break_minutes: 30 }),
    );
    expect(codes([shift('2026-12-06', '10:00', '14:00'), ...week], YOUNG_DOB)).toEqual([]);
  });

  it('warns for work between midnight and 4am', () => {
    expect(codes([shift('2026-12-07', '20:00', '00:30')], YOUNG_DOB)).toEqual([
      'young_midnight',
      'young_late_or_early',
    ]);
    expect(codes([shift('2026-12-07', '03:00', '07:00')], YOUNG_DOB)).toContain('young_midnight');
  });

  it('asks for a check between 10pm and midnight or 4am and 6am', () => {
    expect(codes([shift('2026-12-07', '18:00', '22:00')], YOUNG_DOB)).toEqual([]);
    expect(codes([shift('2026-12-07', '19:00', '23:00')], YOUNG_DOB)).toEqual(['young_late_or_early']);
    expect(codes([shift('2026-12-07', '20:00', '00:00')], YOUNG_DOB)).toEqual(['young_late_or_early']);
    expect(codes([shift('2026-12-07', '05:00', '09:00')], YOUNG_DOB)).toEqual(['young_late_or_early']);
    expect(codes([shift('2026-12-07', '06:00', '10:00')], YOUNG_DOB)).toEqual([]);
  });

  it('needs a 30-minute break over 4.5 hours', () => {
    expect(codes([shift('2026-12-07', '12:00', '16:30')], YOUNG_DOB)).toEqual([]);
    expect(codes([shift('2026-12-07', '12:00', '17:00')], YOUNG_DOB)).toEqual(['break']);
    expect(codes([shift('2026-12-07', '12:00', '17:00', { unpaid_break_minutes: 20 })], YOUNG_DOB)).toEqual(['break']);
    expect(codes([shift('2026-12-07', '12:00', '17:00', { unpaid_break_minutes: 30 })], YOUNG_DOB)).toEqual([]);
  });

  it('treats back-to-back shifts as one stretch', () => {
    expect(codes([shift('2026-12-07', '12:00', '15:00'), shift('2026-12-07', '15:00', '18:00')], YOUNG_DOB)).toEqual([
      'break',
    ]);
  });

  it('needs 12 hours of rest between working days', () => {
    const early = shift('2026-12-08', '09:00', '12:00');
    expect(codes([shift('2026-12-07', '18:00', '21:00'), early], YOUNG_DOB)).toEqual([]);
    expect(codes([shift('2026-12-07', '18:00', '21:30'), early], YOUNG_DOB)).toEqual(['rest']);
  });

  it('applies to under-16s too, and to nobody without a date of birth', () => {
    expect(codes([shift('2026-12-07', '19:00', '23:00')], '2012-01-01')).toEqual(['young_late_or_early']);
    expect(codes([shift('2026-12-07', '19:00', '23:00')], null)).toEqual([]);
  });

  it('uses the age on the shift date, so a mid-week 18th birthday ends the young rules', () => {
    const dob = '2008-12-09';
    expect(codes([shift('2026-12-08', '19:00', '23:00')], dob)).toEqual(['young_late_or_early']);
    expect(codes([shift('2026-12-09', '19:00', '23:00')], dob)).toEqual([]);
  });
});

describe('adult rules', () => {
  it('stays quiet for long and late days', () => {
    expect(
      codes([shift('2026-12-07', '12:00', '01:00', { unpaid_break_minutes: 30 })], ADULT_DOB),
    ).toEqual([]);
  });

  it('needs a 20-minute break over 6 hours', () => {
    expect(codes([shift('2026-12-07', '12:00', '18:00')], ADULT_DOB)).toEqual([]);
    expect(codes([shift('2026-12-07', '11:30', '18:00')], ADULT_DOB)).toEqual(['break']);
    expect(codes([shift('2026-12-07', '11:30', '18:00', { unpaid_break_minutes: 20 })], ADULT_DOB)).toEqual([]);
  });

  it('needs 11 hours of rest, and ignores a split shift gap', () => {
    const late = shift('2026-12-07', '18:00', '23:00');
    expect(codes([late, shift('2026-12-08', '10:00', '14:00')], ADULT_DOB)).toEqual([]);
    expect(codes([late, shift('2026-12-08', '09:30', '14:00')], ADULT_DOB)).toEqual(['rest']);
    expect(codes([shift('2026-12-07', '12:00', '15:00'), shift('2026-12-07', '18:00', '23:00')], ADULT_DOB)).toEqual([]);
  });

  it('checks rest across the start and end of the week, flagged inside the week', () => {
    const dobs = new Map([['e1', ADULT_DOB]]);
    const fromSunday = getWorkingTimeWarnings({
      shifts: [shift('2026-12-06', '20:00', '02:00'), shift('2026-12-07', '09:00', '13:00')],
      datesOfBirth: dobs,
      weekStart: WEEK,
    });
    expect(fromSunday.map(w => [w.code, w.date])).toEqual([['rest', '2026-12-07']]);
    const intoMonday = getWorkingTimeWarnings({
      shifts: [shift('2026-12-13', '20:00', '02:00'), shift('2026-12-14', '09:00', '13:00')],
      datesOfBirth: dobs,
      weekStart: WEEK,
    });
    expect(intoMonday.map(w => [w.code, w.date])).toEqual([['rest', '2026-12-13']]);
  });

  it('counts real hours across the clock changes', () => {
    // Clocks go forward 29 March 2026: 23:00 to 10:00 is 10 hours, not 11.
    expect(
      codes([shift('2026-03-28', '18:00', '23:00'), shift('2026-03-29', '10:00', '14:00')], ADULT_DOB, '2026-03-23'),
    ).toEqual(['rest']);
    // Clocks go back 25 October 2026: 23:00 to 09:00 is 11 hours, not 10.
    expect(
      codes([shift('2026-10-24', '18:00', '23:00'), shift('2026-10-25', '09:00', '13:00')], ADULT_DOB, '2026-10-19'),
    ).toEqual([]);
  });
});

describe('which shifts count', () => {
  it('reads times as the database returns them, with seconds', () => {
    expect(codes([shift('2026-12-13', '11:30:00', '18:00:00')], YOUNG_DOB)).toEqual(['break']);
    expect(codes([shift('2026-12-07', '20:00:00', '00:30:00')], YOUNG_DOB)).toContain('young_midnight');
  });

  it('ignores open, sick, cancelled and zero-length rows', () => {
    expect(
      codes(
        [
          shift('2026-12-07', '20:00', '02:00', { is_open_shift: true }),
          shift('2026-12-07', '20:00', '02:00', { employee_id: null }),
          shift('2026-12-07', '20:00', '02:00', { status: 'cancelled' }),
          shift('2026-12-07', '00:00', '00:00', { status: 'sick' }),
          shift('2026-12-07', '00:00', '00:00'),
        ],
        YOUNG_DOB,
      ),
    ).toEqual([]);
  });
});

describe('loading the check', () => {
  function admin(results: Record<string, { data: unknown; error: { message: string } | null }>) {
    return {
      from: (table: string) => ({ select: () => ({ in: async () => results[table] }) }),
    } as unknown as Parameters<typeof getRotaWorkingTimeCheck>[0];
  }
  const week = [shift('2026-12-07', '11:30', '18:00')];

  it('returns the warnings when both reads work', async () => {
    const result = await getRotaWorkingTimeCheck(
      admin({
        rota_shifts: { data: [], error: null },
        employees: { data: [{ employee_id: 'e1', date_of_birth: ADULT_DOB }], error: null },
      }),
      WEEK,
      week,
    );
    expect(result).toMatchObject({ ok: true, warnings: [{ code: 'break' }] });
  });

  it.each(['rota_shifts', 'employees'])('says it could not run when %s fails to load', async failing => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const results = {
      rota_shifts: { data: [], error: null },
      employees: { data: [], error: null },
      [failing]: { data: null, error: { message: 'boom' } },
    };
    expect(await getRotaWorkingTimeCheck(admin(results), WEEK, week)).toEqual({ ok: false });
    spy.mockRestore();
  });
});
