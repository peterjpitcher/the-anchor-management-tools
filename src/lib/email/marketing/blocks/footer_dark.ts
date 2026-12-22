import { z } from 'zod'

import { GUEST } from '@/lib/brand/palette'

import { escapeEmailText, escapeEmailUrl } from '../escape'
import { defineBlock } from './types'
import { FONT_SANS, FONT_SCRIPT, HTTPS_URL, UNSUBSCRIBE_SLOT_MESSAGE, UNSUBSCRIBE_TOKEN, VENUE, venueContactRows } from './shared'

/**
 * Dark footer on deep green, with the Clicker Script "Where everyone's welcome" line.
 *
 * Pair it with dark-themed sends. Address, phone, socials, the reminder of why this email
 * arrived, and the unsubscribe are all required on every marketing send.
 *
 * The unsubscribe link uses `escapeEmailText` rather than `escapeEmailUrl`. The handover
 * ships the send-time placeholder `%%unsubscribe%%`, which `escapeEmailUrl` would reject
 * for not being absolute. At send time the renderer substitutes a real absolute https URL
 * and validates it there, so the attribute only ever needs HTML escaping here, which
 * `escapeEmailText` does over the same character set.
 */

export const footerDarkSchema = z.object({
  unsubscribe_url: z.literal(UNSUBSCRIBE_TOKEN, { errorMap: () => ({ message: UNSUBSCRIBE_SLOT_MESSAGE }) }),
  // Same slots as the light footer, and for the same reason: the handover's fixed line claims
  // every recipient enquired with us, which is false for a prospecting list. Optional so the
  // block still reproduces the handover file exactly when they are omitted.
  reason_for_contact: z.string().min(1).max(300),
  privacy_notice_url: z.string().url().regex(HTTPS_URL, 'Must be an https link').optional(),
  year: z.string().regex(/^\d{4}$/).optional(),
})

export type FooterDarkData = z.infer<typeof footerDarkSchema>

/** The designer's own wording, kept as the default so the fixture still matches exactly. */
const HANDOVER_REASON = 'You are receiving this because you enquired about a booking or an event with us.'

export const footerDark = defineBlock<FooterDarkData>({
  type: 'footer_dark',
  fixture: 'lib_footer_dark.html',
  schema: footerDarkSchema,
  sample: {
    // The handover ships the send-time placeholder token rather than a real link.
    unsubscribe_url: UNSUBSCRIBE_TOKEN,
    // Stated rather than left to a default. This is the handover's own wording, so the
    // fixture is byte-identical, but no campaign can now omit the field and ship it by
    // accident: why somebody is being emailed has to be a decision, not a fallback.
    reason_for_contact: HANDOVER_REASON,
  },
  render: (data) =>
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" class="wrap" style="width:100%;max-width:600px;border-collapse:collapse;background-color:${GUEST.greenDeep}"><tbody>
<tr><td bgcolor="${GUEST.greenDeep}" align="center" style="background-color:${GUEST.greenDeep};border-top:1px solid rgba(201,160,32,0.35);padding:30px 32px 34px">
<div style="font-family:${FONT_SCRIPT};font-size:26px;line-height:32px;color:${GUEST.goldBright};padding-bottom:10px">Where everyone&rsquo;s welcome</div>
${venueContactRows({ contact: GUEST.creamText, social: '#7a8b7f' })}
<div style="font-family:${FONT_SANS};font-size:12px;line-height:19px;color:#7a8b7f;padding-top:16px">${escapeEmailText(data.reason_for_contact)}<br><a href="${escapeEmailText(data.unsubscribe_url)}" style="color:#7a8b7f;text-decoration:underline">Unsubscribe</a>${data.privacy_notice_url ? ` &nbsp;&middot;&nbsp; <a href="${escapeEmailUrl(data.privacy_notice_url)}" style="color:#7a8b7f;text-decoration:underline">Privacy notice</a>` : ''} &nbsp;&middot;&nbsp; &copy; ${escapeEmailText(data.year ?? '2026')} The Anchor, Stanwell Moor Village</div>
</td></tr>
</tbody></table>`,
  text: (data) =>
    `Where everyone's welcome\n${VENUE.address}\n${VENUE.phone} - ${VENUE.siteUrl}\nFacebook: ${VENUE.facebookUrl}\nInstagram: ${VENUE.instagramUrl}\n\n${data.reason_for_contact}\nUnsubscribe: ${data.unsubscribe_url}\n(c) ${data.year ?? '2026'} The Anchor, Stanwell Moor Village\n`,
})
