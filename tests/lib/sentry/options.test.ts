import { describe, expect, it } from 'vitest'
import { sentryOptions } from '@/lib/sentry/options'

describe('sentryOptions', () => {
  it('switches off each kind of personal data by name, since Sentry 11 ignores sendDefaultPii', () => {
    expect(sentryOptions).not.toHaveProperty('sendDefaultPii')
    expect(sentryOptions.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    })
  })
})
