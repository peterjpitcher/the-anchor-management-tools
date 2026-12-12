import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_NUMBER_PATTERN,
  NI_NUMBER_PATTERN,
  SORT_CODE_PATTERN,
  ageOnDate,
  dateOfBirthError,
  guardianEmailError,
  guardianFieldErrors,
  guardianNameError,
  isUnder18,
  normaliseAccountNumber,
  normaliseNiNumber,
  normaliseSortCode,
} from '@/lib/employees/field-rules';

describe('employee field rules', () => {
  it('normalises an NI number typed with spaces and lower case', () => {
    const value = normaliseNiNumber(' ab 12 34 56 c ');
    expect(value).toBe('AB123456C');
    expect(NI_NUMBER_PATTERN.test(value)).toBe(true);
  });

  it('normalises sort codes however they are typed', () => {
    for (const typed of ['123456', '12 34 56', '12-34-56']) {
      expect(normaliseSortCode(typed)).toBe('12-34-56');
    }
    expect(SORT_CODE_PATTERN.test(normaliseSortCode('12345'))).toBe(false);
  });

  it('strips spaces from an account number', () => {
    expect(normaliseAccountNumber('1234 5678')).toBe('12345678');
    expect(ACCOUNT_NUMBER_PATTERN.test('1234567')).toBe(false);
  });

  it('counts age by calendar date, not elapsed time', () => {
    expect(ageOnDate('2010-11-03', '2026-11-02')).toBe(15);
    expect(ageOnDate('2010-11-02', '2026-11-02')).toBe(16);
  });

  it('checks a date of birth', () => {
    const today = '2026-11-02';
    expect(dateOfBirthError('', today)).toBe('Date of birth is required');
    expect(dateOfBirthError('2026-02-30', today)).toBe('Enter a real date of birth');
    expect(dateOfBirthError('2026-11-02', today)).toBe('Date of birth must be in the past');
    expect(dateOfBirthError('2010-11-03', today)).toMatch(/at least 16/);
    expect(dateOfBirthError('1920-01-01', today)).toMatch(/over 100/);
    expect(dateOfBirthError('2010-11-02', today)).toBeNull();
    expect(dateOfBirthError('1990-06-15', today)).toBeNull();
  });

  it('flags under-18s', () => {
    expect(isUnder18('2009-11-03', '2026-11-02')).toBe(true);
    expect(isUnder18('2008-11-02', '2026-11-02')).toBe(false);
    expect(isUnder18(null, '2026-11-02')).toBe(false);
  });
});

describe('parent or guardian rules', () => {
  const TODAY = '2026-12-13';

  it('asks for both fields only when the person is under 18 on the date', () => {
    expect(guardianFieldErrors({ date_of_birth: '2008-12-14' }, TODAY)).toEqual({
      guardian_name: expect.any(String),
      guardian_email: expect.any(String),
    });
    // 18 today: nothing is asked.
    expect(guardianFieldErrors({ date_of_birth: '2008-12-13' }, TODAY)).toEqual({});
    expect(guardianFieldErrors({ date_of_birth: '1990-01-01' }, TODAY)).toEqual({});
    expect(guardianFieldErrors({ date_of_birth: null }, TODAY)).toEqual({});
  });

  it('accepts a full name and a real address, and says what is wrong otherwise', () => {
    expect(guardianFieldErrors({ date_of_birth: '2010-01-01', guardian_name: 'Pat Reed', guardian_email: 'pat@example.com' }, TODAY)).toEqual({});
    expect(guardianNameError('P')).not.toBeNull();
    expect(guardianNameError('   ')).not.toBeNull();
    expect(guardianEmailError('pat@')).not.toBeNull();
    expect(guardianEmailError('pat reed@example.com')).not.toBeNull();
    expect(guardianEmailError('')).not.toBeNull();
    expect(guardianEmailError(' pat@example.com ')).toBeNull();
  });
});
