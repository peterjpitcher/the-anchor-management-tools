import { describe, expect, it } from 'vitest'
import { SLIP_TEXT_MAX, parseSlipText } from '@/lib/vouchers/slip-text'

describe('parseSlipText', () => {
  it('trims the words', () => {
    expect(parseSlipText('  £10 towards food.  ')).toEqual({ ok: true, value: '£10 towards food.' })
  })

  it('accepts exactly 140 characters and refuses 141', () => {
    expect(parseSlipText('a'.repeat(SLIP_TEXT_MAX))).toEqual({ ok: true, value: 'a'.repeat(SLIP_TEXT_MAX) })
    const result = parseSlipText('a'.repeat(SLIP_TEXT_MAX + 1))
    expect(result.ok).toBe(false)
  })

  it('counts after trimming, so padding does not push it over', () => {
    expect(parseSlipText(` ${'a'.repeat(SLIP_TEXT_MAX)} `).ok).toBe(true)
  })

  it('clears on empty, spaces only or null', () => {
    expect(parseSlipText('')).toEqual({ ok: true, value: null })
    expect(parseSlipText('   ')).toEqual({ ok: true, value: null })
    expect(parseSlipText(null)).toEqual({ ok: true, value: null })
  })

  it('turns line breaks and runs of spaces into single spaces, since it goes to a receipt printer as one line', () => {
    expect(parseSlipText('One pint.\n\nOr  a   glass.\r\nNot both.')).toEqual({
      ok: true,
      value: 'One pint. Or a glass. Not both.',
    })
  })

  it('refuses something that is not text', () => {
    expect(parseSlipText(42).ok).toBe(false)
  })
})
