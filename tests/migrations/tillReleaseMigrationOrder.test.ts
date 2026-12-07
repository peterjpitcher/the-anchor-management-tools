import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The till release's migrations were written before later migrations
// reached main. Supabase applies files in name order, so each must sort after
// the newest migration already on main (20261206194203) and keep its order.
const RELEASE_SUFFIXES = [
  'voucher_till_qr',
  'cashup_sessions_till_columns',
  'till_upsert_cashup_session',
  'till_cashup_takeover',
  'cashup_sales_breakdowns_allow_negative',
  'cashup_upsert_refuses_till_sent',
  'cashup_till_sent_table_guards',
];
const NEWEST_ON_MAIN = '20261206194203';

describe('till release migration order', () => {
  const files = readdirSync(path.join(process.cwd(), 'supabase/migrations'))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  const release = RELEASE_SUFFIXES.map((suffix) => {
    const matches = files.filter((name) => name.endsWith(`_${suffix}.sql`));
    expect(matches, suffix).toHaveLength(1);
    return matches[0];
  });

  it('runs every release migration after the newest migration on main', () => {
    for (const name of release) {
      expect(name.slice(0, 14) > NEWEST_ON_MAIN, name).toBe(true);
    }
  });

  it('keeps the release migrations in their order', () => {
    expect([...release].sort()).toEqual(release);
    expect(release.map((name) => name.slice(0, 14))).toEqual([
      '20261207100000',
      '20261207100100',
      '20261207100200',
      '20261207100300',
      '20261207100400',
      '20261207100500',
      '20261207100600',
    ]);
  });

  it('leaves nothing named with the old 20261205100 timestamps', () => {
    expect(files.filter((name) => name.startsWith('20261205100'))).toEqual([]);
  });
});
