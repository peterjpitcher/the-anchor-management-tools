/**
 * Row click helpers shared by the DS Table and DataTable. A clickable row ignores clicks that
 * land on its own controls (buttons, links, inputs, labels), so pressing one does not also
 * open the row.
 */
export const ROW_CLICK_IGNORE_SELECTOR = [
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'label',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[data-row-click-ignore="true"]',
].join(',')

export function shouldIgnoreRowClick(target: EventTarget | null) {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  // React events bubble through portals, so a click in a portalled menu opened from the row
  // reaches the row too; closest() still finds its button and the click is ignored.
  return Boolean(target.closest(ROW_CLICK_IGNORE_SELECTOR))
}
