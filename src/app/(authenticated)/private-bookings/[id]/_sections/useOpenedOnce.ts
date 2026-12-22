import { useState } from "react";

/**
 * True from the first time `open` is true. A dialog rendered behind this loads its code when it is
 * first opened, then stays mounted so it can animate closed and keep its state as before.
 */
export function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) {
    setOpened(true);
  }
  return opened || open;
}
