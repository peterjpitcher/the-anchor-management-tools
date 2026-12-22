// Staff screens say "sign in", as the sign-in screens themselves do, never "log in".

import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('next/image', () => ({
  default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} />,
}))
vi.mock('next/navigation', () => ({
  usePathname: () => '/onboarding/success',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))

import OnboardingSuccessPage from '@/app/(employee-onboarding)/onboarding/success/page'
import ErrorPage from '@/app/error/page'

describe('sign-in wording', () => {
  it('tells a new starter how to sign in next time', async () => {
    render(await OnboardingSuccessPage({ searchParams: Promise.resolve({}) }))

    expect(screen.getByText('How to Sign In Next Time')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/log ?in/i)
  })

  it('offers a fresh reset email for an expired link', async () => {
    render(await ErrorPage({ searchParams: Promise.resolve({ code: 'otp_expired' }) }))

    expect(screen.getByText(/request a new reset email below/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Request a new reset email' })).toHaveAttribute('href', '/auth/reset-password')
    expect(screen.getByText('REF-otp_expired')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/log ?in/i)
  })

  it('does not echo a code it does not recognise, and offers no reset link', async () => {
    render(await ErrorPage({ searchParams: Promise.resolve({ code: 'Call 0800 SCAM now' }) }))

    expect(screen.getByText('Something Went Wrong')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/SCAM/)
    expect(screen.queryByRole('link', { name: 'Request a new reset email' })).toBeNull()
  })
})
