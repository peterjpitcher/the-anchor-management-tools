'use client'

import { useMemo, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { signIn as signInAction } from '@/app/actions/auth'
import { Button, Field, Input, toast } from '@/ds'
import { safeRelativePath } from '@/lib/portal/next-path'
import { AuthCard, AuthLink } from '../../_components/AuthCard'

const LOGIN_REDIRECT_COOKIE = 'post_login_redirect'

/**
 * The page to open after signing in: a path on this site only, never another site and never
 * a sign-in page. `safeRelativePath` also refuses a backslash, which browsers read as `//`, so
 * `/\evil.example` cannot send someone away after they have typed their password.
 */
function sanitizeRedirectTarget(raw: string | null) {
  const path = safeRelativePath(raw)
  if (!path) return '/dashboard'
  if (path.toLowerCase().startsWith('/auth/')) return '/dashboard'
  return path
}

function getCookie(name: string): string | null {
  if (typeof document === 'undefined') return null
  const namePrefix = `${name}=`
  const cookieEntry = document.cookie
    .split(';')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(namePrefix))
  if (!cookieEntry) return null
  return decodeURIComponent(cookieEntry.slice(namePrefix.length))
}

function clearCookie(name: string) {
  if (typeof document === 'undefined') return
  document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`
}

export default function LoginClient() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const router = useRouter()
  const searchParams = useSearchParams()

  // `next` (a link that asks for sign-in on purpose), the legacy `redirectedFrom`, or the cookie
  // the proxy sets when it sends a signed-out visitor here from the page they wanted.
  const nextParam = searchParams.get('next')
  const redirectedFrom = searchParams.get('redirectedFrom')
  const redirectTo = useMemo(() => {
    const cookieRedirectTarget = getCookie(LOGIN_REDIRECT_COOKIE)
    return sanitizeRedirectTarget(nextParam || redirectedFrom || cookieRedirectTarget)
  }, [nextParam, redirectedFrom])

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()

    if (!email.trim()) {
      toast.error('Enter your email address')
      return
    }
    if (!password) {
      toast.error('Enter your password')
      return
    }

    setLoading(true)
    try {
      // The server decides where a portal-only user goes, honouring this only when it is a safe
      // /portal/ link (an emailed training link, say); everyone else goes to redirectTo.
      const res = await signInAction(email.trim(), password, redirectTo)
      if ('error' in res && res.error) {
        toast.error(String(res.error))
        setLoading(false)
        return
      }

      toast.success('Signed in')
      clearCookie(LOGIN_REDIRECT_COOKIE)
      const destination = ('redirectTo' in res && res.redirectTo) ? res.redirectTo : redirectTo
      router.replace(destination)
      router.refresh()
    } catch {
      toast.error('Something went wrong. Please try again.')
      setLoading(false)
    }
  }

  return (
    <AuthCard
      title="Sign In"
      lead="Enter your credentials to continue."
      footer={<>&copy; {new Date().getFullYear()} Orange Jelly</>}
    >
      <form onSubmit={handleSubmit} autoComplete="on" className="flex flex-col gap-4">
        <Field label="Email address" required>
          <Input
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
          />
        </Field>

        <Field label="Password" required>
          <Input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>

        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <AuthLink href="/auth/reset-password">Forgot password?</AuthLink>
          {redirectTo !== '/dashboard' && (
            <span className="min-w-0 truncate text-xs text-text-soft">After sign in: {redirectTo}</span>
          )}
        </div>

        <Button type="submit" variant="primary" size="lg" loading={loading} className="w-full">
          Sign In
        </Button>
      </form>
    </AuthCard>
  )
}
