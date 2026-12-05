/**
 * The wizard's "settings beside the document" layout, shared by the steps that show the PDF.
 *
 * From the `lg` breakpoint the workspace is one screen tall and each side scrolls on its own, so
 * the settings stay in view while a long document is scrolled to its last page. A sticky settings
 * column cannot do this here: the Card around each step clips its content, which makes the card
 * the sticky column's scroll box, and the card itself never scrolls.
 */

/**
 * The grid that holds both sides. Add the column widths beside it.
 *
 * 20rem (the app sets 1rem to 14px) is what sits below the workspace on step 3 at its fullest (two notices and the Back and
 * Continue row, measured on production). Leaving that much means the page never scrolls further
 * than the workspace's own top edge, so with the page at its foot the settings, the document,
 * the notices and Continue are all on screen together.
 */
export const WORKSPACE_GRID = 'grid gap-6 lg:h-[calc(100dvh-20rem)] lg:min-h-[30rem] lg:grid-rows-[minmax(0,1fr)]'

/** The settings side. */
export const WORKSPACE_SETTINGS_PANE = 'flex min-h-0 flex-col gap-5 lg:overflow-y-auto lg:pr-2'

/**
 * The document side. The page column inside it is measured for its width, so the measured element
 * goes inside this one: a scrollbar here must not be counted as room for the page.
 */
export const WORKSPACE_DOCUMENT_PANE = 'min-h-0 min-w-0 lg:overflow-y-auto'
