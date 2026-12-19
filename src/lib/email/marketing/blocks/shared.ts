/**
 * Markup fragments that several blocks repeat word for word.
 *
 * Every value here is copied exactly from the designer's handover files, and each block that
 * uses one must still reproduce its fixture byte for byte (`blocks.fidelity.test.ts` and
 * `campaign.fidelity.test.ts`). Changing a value here changes every block that uses it, which
 * is the point: the font stack or the venue's address is then fixed in one place.
 */

/**
 * The send-time placeholder for the recipient's unsubscribe URL. Both footer blocks require
 * exactly this value, and stage two of rendering swaps it for the real link.
 */
export const UNSUBSCRIBE_TOKEN = '%%unsubscribe%%'

/**
 * The footers' unsubscribe slot. Only the placeholder is accepted, so a campaign cannot carry
 * a hard-coded, stale or empty link in place of the recipient's own.
 */
export const UNSUBSCRIBE_SLOT_MESSAGE = `Must be the placeholder ${UNSUBSCRIBE_TOKEN}, which is replaced with each recipient's own link`

/** An https link the renderer may put in an href. */
export const HTTPS_URL = /^https:\/\//i

/** Body copy: Outfit, then system sans fallbacks. */
export const FONT_SANS = "'Outfit','Helvetica Neue',Helvetica,Arial,sans-serif"

/** Headings: DM Serif Display, then system serif fallbacks. */
export const FONT_SERIF = "'DM Serif Display',Georgia,'Times New Roman',serif"

/** The "Where everyone's welcome" script line. */
export const FONT_SCRIPT = "'Clicker Script','Segoe Script','Brush Script MT',cursive"

/** The venue details printed in both footers. */
export const VENUE = {
  address: 'The Anchor, Horton Road, Stanwell Moor, Surrey TW19 6AQ',
  phone: '01753 682707',
  siteUrl: 'https://www.the-anchor.pub',
  siteLabel: 'the-anchor.pub',
  facebookUrl: 'https://www.facebook.com/theanchorpubsm/',
  instagramUrl: 'https://www.instagram.com/theanchor.pub/',
} as const

/**
 * The address and phone line, then the social links line, shared by both footers. Only the
 * text colours differ between the light and dark footer.
 */
export function venueContactRows(colours: { contact: string; social: string }): string {
  return `<div style="font-family:${FONT_SANS};font-size:13px;line-height:21px;color:${colours.contact}">${VENUE.address}<br>${VENUE.phone} &middot; <a href="${VENUE.siteUrl}" style="color:${colours.contact};text-decoration:underline">${VENUE.siteLabel}</a></div>
<div style="font-family:${FONT_SANS};font-size:13px;line-height:21px;color:${colours.social};padding-top:12px"><a href="${VENUE.facebookUrl}" style="color:${colours.social};text-decoration:underline">Facebook</a> &nbsp;&middot;&nbsp; <a href="${VENUE.instagramUrl}" style="color:${colours.social};text-decoration:underline">Instagram</a></div>`
}

/**
 * The rounded ("pill") button cell used by every call to action.
 *
 * `href` and `label` must already be escaped. A filled button passes `fill`; an outline
 * button passes `border` instead. The padding, size and colours vary between blocks, so they
 * are arguments rather than baked in.
 */
export function pillButtonCell(options: {
  href: string
  label: string
  padding: string
  fontSize: string
  textColour: string
  fill?: string
  border?: string
}): string {
  const cellAttrs = options.fill
    ? ` bgcolor="${options.fill}" style="background-color:${options.fill};border-radius:999px"`
    : ` style="border:${options.border};border-radius:999px"`
  return `<td align="center"${cellAttrs}><a href="${options.href}" style="display:block;padding:${options.padding};font-family:${FONT_SANS};font-size:${options.fontSize};font-weight:600;line-height:20px;color:${options.textColour};text-decoration:none">${options.label}</a></td>`
}
