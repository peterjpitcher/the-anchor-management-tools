import { afterEach, describe, expect, it, vi } from 'vitest'
import { recruitmentErrorMessage } from '../errors'

describe('recruitmentErrorMessage', () => {
  afterEach(() => vi.restoreAllMocks())

  it('keeps a plain sentence the service wrote', () => {
    expect(recruitmentErrorMessage(new Error('This slot is already full.'), 'Failed.')).toBe('This slot is already full.')
  })

  it.each([
    'duplicate key value violates unique constraint "recruitment_candidates_email_key"',
    'column recruitment_applications.foo does not exist',
    'CV storage failed: The resource already exists',
    'TypeError: fetch failed',
  ])('replaces the raw fault %j with the fallback', (message) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(recruitmentErrorMessage(new Error(message), 'Failed to update candidate.')).toBe('Failed to update candidate.')
  })

  it('replaces a PostgREST-shaped error and anything that is not an Error', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const pg = Object.assign(new Error('something odd'), { code: '23505', details: 'Key exists', hint: null })
    expect(recruitmentErrorMessage(pg, 'Failed.')).toBe('Failed.')
    expect(recruitmentErrorMessage({ message: 'raw' }, 'Failed.')).toBe('Failed.')
    expect(recruitmentErrorMessage(undefined, 'Failed.')).toBe('Failed.')
  })
})
