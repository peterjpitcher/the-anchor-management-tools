import { describe, expect, it } from 'vitest'
import { isProtectedShortLinkSlug, protectedShortLinkReason, TILL_RECEIPT_SHORT_LINK_SLUG } from '@/lib/short-links/routing'

// The till prints l.the-anchor.pub/148ep7 as the QR code on every receipt (cross-app review,
// 19 December 2026), so the short-links screen must not delete or repoint it.
describe('the till receipt short link', () => {
  it('is protected like the review links, whatever the case', () => {
    expect(TILL_RECEIPT_SHORT_LINK_SLUG).toBe('148ep7')
    expect(isProtectedShortLinkSlug('148ep7')).toBe(true)
    expect(isProtectedShortLinkSlug(' 148EP7 ')).toBe(true)
    expect(isProtectedShortLinkSlug('feedback')).toBe(true)
    expect(isProtectedShortLinkSlug('148ep8')).toBe(false)
  })

  it('tells staff why it cannot be changed', () => {
    expect(protectedShortLinkReason('148ep7')).toBe('is printed as the QR code on every till receipt')
    expect(protectedShortLinkReason('review')).toBe('powers the guest review funnel')
  })
})
