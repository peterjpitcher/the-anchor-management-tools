import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { footer } from '../blocks/footer'
import { footerDark } from '../blocks/footer_dark'
import { marketingContentSchema, validateMarketingContent, type MarketingContent } from '../registry'
import {
  UNSUBSCRIBE_TOKEN,
  applyTextDeliveryTransforms,
  collectDestinationUrls,
  prepareCampaign,
  renderCampaignHtml,
  renderCampaignText,
  renderMarketingEmail,
} from '../render'

/**
 * The guarantees around the unsubscribe link and the plain-text part (review findings 1, 7, 9,
 * 10 and 11 of December 2026).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CAMPAIGNS_DIR = path.join(HERE, '..', 'campaigns')

function loadCampaign(file: string): MarketingContent {
  return marketingContentSchema.parse(JSON.parse(readFileSync(path.join(CAMPAIGNS_DIR, file), 'utf8')))
}

const campaign = loadCampaign('christmas-and-lunch-2026.json')

/** The attributed URL the cron really sends: two query parameters, so a raw `&`. */
const ATTRIBUTED_UNSUBSCRIBE = 'https://management.orangejelly.co.uk/api/unsubscribe?t=tok-abc&c=rec-1'

const FOOTER_DATA = {
  unsubscribe_url: UNSUBSCRIBE_TOKEN,
  reason_for_contact: 'You enquired with us.',
  year: '2026',
}

function withoutFooter(content: MarketingContent): MarketingContent {
  return { ...content, blocks: content.blocks.filter((block) => !['footer', 'footer_dark'].includes(block.type)) }
}

describe('a visible unsubscribe link is guaranteed', () => {
  it('validation refuses a campaign with no footer block', () => {
    const issues = validateMarketingContent(withoutFooter(campaign))
    expect(issues).toEqual([expect.objectContaining({ index: null, message: expect.stringMatching(/needs a footer block/) })])
  })

  it('every stored campaign file passes the footer and unsubscribe rules, return-visit templates included', () => {
    const files = readdirSync(CAMPAIGNS_DIR).filter((file) => file.endsWith('.json'))
    expect(files.length).toBeGreaterThan(30)
    for (const file of files) {
      // Only the footer rules are asserted here: one older file has an unrelated image fault.
      const footerIssues = validateMarketingContent(loadCampaign(file)).filter(
        (issue) => issue.index === null || issue.type === 'footer' || issue.type === 'footer_dark',
      )
      expect({ file, footerIssues }).toEqual({ file, footerIssues: [] })
    }
  })

  it.each([
    ['footer', footer],
    ['footer_dark', footerDark],
  ])('the %s block accepts only the placeholder as its unsubscribe link', (_name, block) => {
    expect(block.schema.safeParse({ ...FOOTER_DATA }).success).toBe(true)
    for (const bad of ['https://example.com/unsubscribe', '', '#', 'mailto:stop@example.com']) {
      expect(block.schema.safeParse({ ...FOOTER_DATA, unsubscribe_url: bad }).success).toBe(false)
    }
  })

  it('rendering throws when the HTML would carry no unsubscribe link', () => {
    // Skips validation, as a stored campaign saved before the footer rule would.
    expect(() =>
      renderMarketingEmail(withoutFooter(campaign), { unsubscribeUrl: ATTRIBUTED_UNSUBSCRIBE }),
    ).toThrow(/no visible unsubscribe link/)
  })
})

describe('the unsubscribe URL in HTML', () => {
  it('is entity-escaped inside the href, so the second query parameter survives', () => {
    const { html } = renderMarketingEmail(campaign, { unsubscribeUrl: ATTRIBUTED_UNSUBSCRIBE })
    expect(html).toContain('href="https://management.orangejelly.co.uk/api/unsubscribe?t=tok-abc&amp;c=rec-1"')
    expect(html).not.toContain(`href="${ATTRIBUTED_UNSUBSCRIBE}"`)
  })

  it('is never shortened or tagged even once escaped', () => {
    const linkMap = Object.fromEntries(collectDestinationUrls(campaign).map((url, i) => [url, `https://l.the-anchor.pub/s${i}`]))
    const { html } = renderMarketingEmail(campaign, {
      unsubscribeUrl: ATTRIBUTED_UNSUBSCRIBE,
      linkMap,
      recipientRef: 'rec-1',
      utm: { source: 'marketing_email', medium: 'email', campaign: 'x' },
    })
    expect(html).toContain('unsubscribe?t=tok-abc&amp;c=rec-1"')
    expect(html).not.toMatch(/unsubscribe\?t=tok-abc[^"]*utm_/)
  })
})

describe('the plain-text part', () => {
  it('replaces every placeholder, not just the first', () => {
    const text = applyTextDeliveryTransforms(`Stop: ${UNSUBSCRIBE_TOKEN}\nAgain: ${UNSUBSCRIBE_TOKEN}\n`, {
      unsubscribeUrl: ATTRIBUTED_UNSUBSCRIBE,
    })
    expect(text).toBe(`Stop: ${ATTRIBUTED_UNSUBSCRIBE}\nAgain: ${ATTRIBUTED_UNSUBSCRIBE}\n`)
  })

  it('sends campaign links through the same short links as the HTML part, stamped with the recipient', () => {
    const destinations = collectDestinationUrls(campaign)
    const linkMap = Object.fromEntries(destinations.map((url, i) => [url, `https://l.the-anchor.pub/s${i}`]))
    const { text } = renderMarketingEmail(campaign, {
      unsubscribeUrl: ATTRIBUTED_UNSUBSCRIBE,
      linkMap,
      recipientRef: 'rec-1',
    })

    const plain = renderCampaignText(campaign)
    const inText = destinations.filter((url) => plain.includes(url))
    expect(inText.length).toBeGreaterThan(0)
    for (const url of inText) {
      const index = destinations.indexOf(url)
      expect(text).toContain(`https://l.the-anchor.pub/s${index}?utm_content=rec-1`)
    }
    expect(text).toContain(ATTRIBUTED_UNSUBSCRIBE)
  })

  it('tags unmapped venue links with UTM, keeps trailing punctuation outside the link, and leaves the privacy notice plain', () => {
    const text = applyTextDeliveryTransforms(
      'Menu: https://www.the-anchor.pub/food-menu.\nPrivacy notice: https://www.the-anchor.pub/privacy-policy\n',
      { unsubscribeUrl: ATTRIBUTED_UNSUBSCRIBE, utm: { source: 's', medium: 'm', campaign: 'c' } },
    )
    expect(text).toBe(
      'Menu: https://www.the-anchor.pub/food-menu?utm_source=s&utm_medium=m&utm_campaign=c.\n' +
        'Privacy notice: https://www.the-anchor.pub/privacy-policy\n',
    )
  })
})

describe('the first stage is computed once per campaign', () => {
  it('gives byte-identical output with a prepared campaign as without', () => {
    const prepared = prepareCampaign(campaign)
    expect(prepared.html).toBe(renderCampaignHtml(campaign))
    expect(prepared.text).toBe(renderCampaignText(campaign))

    for (const recipient of ['a', 'b']) {
      const context = { unsubscribeUrl: `${ATTRIBUTED_UNSUBSCRIBE}${recipient}`, recipientRef: recipient }
      expect(renderMarketingEmail(campaign, context, prepared)).toEqual(renderMarketingEmail(campaign, context))
    }
  })
})

describe('the footer privacy link', () => {
  it.each([
    ['footer', footer],
    ['footer_dark', footerDark],
  ])('%s accepts https only and escapes it as a URL', (_name, block) => {
    expect(block.schema.safeParse({ ...FOOTER_DATA, privacy_notice_url: 'http://www.the-anchor.pub/privacy-policy' }).success).toBe(false)
    expect(block.schema.safeParse({ ...FOOTER_DATA, privacy_notice_url: 'javascript:alert(1)' }).success).toBe(false)

    const html = block.render(
      block.schema.parse({ ...FOOTER_DATA, privacy_notice_url: 'https://www.the-anchor.pub/privacy-policy?a=1&b=2' }) as never,
    )
    expect(html).toContain('href="https://www.the-anchor.pub/privacy-policy?a=1&amp;b=2"')
  })
})
