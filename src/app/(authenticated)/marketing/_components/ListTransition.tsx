'use client'

import { useRouter } from 'next/navigation'
import { createContext, useContext, useTransition } from 'react'

interface ListTransitionValue {
  navigate: (href: string) => void
  isPending: boolean
}

const ListTransitionContext = createContext<ListTransitionValue | null>(null)

/**
 * One transition shared by a server-rendered list and the controls that change it (filters,
 * the pager). While the next page renders on the server, `ListTransitionRegion` dims the rows
 * that are still showing, so the change is visible where the person is looking.
 */
export function ListTransition({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()

  function navigate(href: string) {
    startTransition(() => {
      router.push(href, { scroll: false })
    })
  }

  return (
    <ListTransitionContext.Provider value={{ navigate, isPending }}>
      {children}
      {isPending && (
        <p role="status" className="sr-only">
          Updating the list
        </p>
      )}
    </ListTransitionContext.Provider>
  )
}

/** Dims its children while the surrounding `ListTransition` is loading the next view. */
export function ListTransitionRegion({ children }: { children: React.ReactNode }) {
  const isPending = useContext(ListTransitionContext)?.isPending ?? false
  return (
    <div
      aria-busy={isPending}
      className={isPending ? 'pointer-events-none opacity-60 transition-opacity' : 'transition-opacity'}
    >
      {children}
    </div>
  )
}

/** Navigates inside the surrounding `ListTransition`, or plainly when there is none. */
export function useListNavigate(): (href: string) => void {
  const context = useContext(ListTransitionContext)
  const router = useRouter()
  return context?.navigate ?? ((href: string) => router.push(href))
}
