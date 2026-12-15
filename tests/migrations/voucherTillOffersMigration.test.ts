import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The offer columns' migration (L15 part C). The checks cannot run here (the Postgres harnesses
// need a throwaway database), so this pins the shape that matters: additive, one transaction,
// safe to run twice, and every branch of the check states its nulls, because a CHECK passes on NULL.
const sql = readFileSync(path.join(process.cwd(), 'supabase/migrations/20261215120000_voucher_till_offers.sql'), 'utf8')
const code = sql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')

describe('20261215120000_voucher_till_offers', () => {
  it('is one transaction, additive, and replaces no function and changes no data', () => {
    expect(code.match(/^begin;/gm)).toHaveLength(1)
    expect(code.match(/^commit;/gm)).toHaveLength(1)
    expect(code).not.toMatch(/\bdrop (table|column|function)\b/i)
    expect(code).not.toMatch(/create or replace/i)
    expect(code).not.toMatch(/^\s*(update|insert|delete)\b/im)
  })

  it('adds exactly the six columns, each only if missing, with the contract defaults', () => {
    for (const column of [
      'till_offer_kind text',
      'till_offer_percent smallint',
      'till_offer_max_items smallint',
      "till_extra_with_category_codes text[] not null default '{}'",
      "till_extra_product_ids uuid[] not null default '{}'",
      'till_rules_printed boolean not null default true',
    ]) {
      expect(code, column).toContain(`add column if not exists ${column}`)
    }
  })

  it('drops each check before adding it, so a second run is safe', () => {
    for (const name of ['voucher_types_till_offer_shape', 'voucher_types_till_extra_pair']) {
      const drop = code.indexOf(`drop constraint if exists ${name}`)
      const add = code.indexOf(`add constraint ${name}`)
      expect(drop, name).toBeGreaterThan(-1)
      expect(add, name).toBeGreaterThan(drop)
    }
  })

  it('states the nulls in every branch (a CHECK passes on NULL) and uses cardinality for the empty arrays', () => {
    expect(code).toContain('till_offer_kind is null')
    expect(code).toContain('till_offer_max_items is not null')
    expect(code).toContain('till_offer_percent is not null')
    expect(code).toContain("till_offer_kind is not distinct from 'free'")
    expect(code).toContain("till_offer_kind is not distinct from 'percent'")
    expect(code).toContain('till_offer_max_items between 1 and 50')
    expect(code).toContain('till_offer_percent between 1 and 100')
    expect(code).toContain('cardinality(till_extra_with_category_codes) = 0')
    expect(code).not.toContain('array_length')
  })
})
