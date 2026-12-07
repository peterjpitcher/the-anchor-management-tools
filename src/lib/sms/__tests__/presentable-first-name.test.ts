import { describe, expect, it } from 'vitest'
import { getPresentableFirstName } from '@/lib/sms/name-utils'

describe('getPresentableFirstName', () => {
  it.each([
    ['KATHRYN', 'Kathryn'],
    ['christian', 'Christian'],
    ['  MARY-JANE ', 'Mary-Jane'],
    ["o'neil", "O'Neil"],
    ['anne marie', 'Anne Marie'],
    ['ÉLODIE', 'Élodie'],
  ])('tidies a name typed in one case: %s', (typed, shown) => {
    expect(getPresentableFirstName(typed)).toBe(shown)
  })

  it.each(['McKee', 'DeShawn', 'Kathryn'])('leaves a mixed-case name as typed: %s', (typed) => {
    expect(getPresentableFirstName(typed)).toBe(typed)
  })

  it.each([null, undefined, '', 'guest', 'Unknown'])('falls back to "there" for no real name: %s', (typed) => {
    expect(getPresentableFirstName(typed)).toBe('there')
  })
})
