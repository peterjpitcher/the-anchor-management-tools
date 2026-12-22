import { describe, expect, it } from 'vitest'
import { describeInviteStatus, isInviteExpired } from '@/lib/employees/invite-status'

const invite = { sentAt: '2026-12-03T10:00:00Z', expiresAt: '2026-12-10T10:00:00Z' }

describe('invite status wording', () => {
  it('says when the invite went and when it runs out', () => {
    const now = new Date('2026-12-05T12:00:00Z')
    expect(isInviteExpired(invite, now)).toBe(false)
    expect(describeInviteStatus(invite, now)).toBe('Invite sent 3 Dec 2026, expires 10 Dec 2026')
  })

  it('says expired once the link has run out', () => {
    const now = new Date('2026-12-11T09:00:00Z')
    expect(isInviteExpired(invite, now)).toBe(true)
    expect(describeInviteStatus(invite, now)).toBe('Invite sent 3 Dec 2026, expired 10 Dec 2026')
  })
})
