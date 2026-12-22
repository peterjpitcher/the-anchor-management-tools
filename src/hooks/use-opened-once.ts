import { useState } from 'react'

/**
 * True from the first time `open` is true onwards. Pair it with a `next/dynamic` dialog that is
 * closed by default: `{openedOnce && <LazyModal open={open} />}` downloads the dialog's code
 * only when someone first opens it, and keeps it mounted afterwards so its close animation and
 * any state it keeps between openings behave as before.
 */
export function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open)
  if (open && !opened) setOpened(true)
  return opened || open
}
