import { describe, expect, it } from 'vitest'
import { decodeHtmlEntities, htmlToPlainText, parseEntitlementHtml } from '@/lib/vouchers/html-text'

describe('decodeHtmlEntities', () => {
  it('decodes the entities the voucher text carries', () => {
    expect(decodeHtmlEntities('&pound;10 towards food &amp; drink')).toBe('£10 towards food & drink')
    expect(decodeHtmlEntities('A bottle of ros&eacute;, the Anchor&rsquo;s best')).toBe('A bottle of rosé, the Anchor’s best')
    expect(decodeHtmlEntities('&ldquo;Cheers&rdquo; &hellip; &middot; &ndash;')).toBe('“Cheers” … · –')
  })

  it('decodes numeric entities, decimal and hexadecimal', () => {
    expect(decodeHtmlEntities('&#163;5 and &#xA3;6 and &#X41;')).toBe('£5 and £6 and A')
  })

  it('decodes in one pass, so a doubled entity is not decoded twice', () => {
    expect(decodeHtmlEntities('&amp;pound;')).toBe('&pound;')
    expect(decodeHtmlEntities('&amp;amp;')).toBe('&amp;')
  })

  it('leaves an unknown or malformed entity as written', () => {
    expect(decodeHtmlEntities('&nonsense; &#0; &#xD800; &#1114112; a & b')).toBe('&nonsense; &#0; &#xD800; &#1114112; a & b')
  })

  it('leaves text with no entity alone', () => {
    expect(decodeHtmlEntities('Plain £10 text, rosé')).toBe('Plain £10 text, rosé')
  })
})

describe('htmlToPlainText', () => {
  it('strips tags, then decodes, so an escaped tag stays text', () => {
    expect(htmlToPlainText('<strong>Two</strong> &lt;b&gt;roasts&lt;/b&gt;')).toBe('Two <b>roasts</b>')
  })

  it('turns a line break into a space and collapses white space', () => {
    expect(htmlToPlainText('One<br/>two\n\n  three')).toBe('One two three')
  })
})

describe('parseEntitlementHtml', () => {
  it('reads paragraphs and a list in order', () => {
    const html =
      '<p>This voucher may be exchanged for one of the following:</p><ul><li>One pint of any available draught product</li><li>One regular soft drink</li></ul><p>Doubles &amp; cocktails are excluded.</p>'
    expect(parseEntitlementHtml(html)).toEqual([
      { type: 'paragraph', text: 'This voucher may be exchanged for one of the following:' },
      { type: 'list', items: ['One pint of any available draught product', 'One regular soft drink'] },
      { type: 'paragraph', text: 'Doubles & cocktails are excluded.' },
    ])
  })

  it('drops any other tag and keeps its text', () => {
    expect(parseEntitlementHtml('<p>Show the <em>email</em> at the <a href="https://example.com">bar</a>.</p>')).toEqual([
      { type: 'paragraph', text: 'Show the email at the bar.' },
    ])
  })

  it('skips empty blocks and treats bare text as one paragraph', () => {
    expect(parseEntitlementHtml('<p> </p><ul></ul>')).toEqual([])
    expect(parseEntitlementHtml('Just words &pound;5')).toEqual([{ type: 'paragraph', text: 'Just words £5' }])
    expect(parseEntitlementHtml('')).toEqual([])
  })

  it('reads the real seeded wording', () => {
    const blocks = parseEntitlementHtml(
      '<p>This voucher may be exchanged for one 750ml bottle of available house red, white or ros&eacute; still wine. It does not include sparkling wine.</p><p>Alcohol may only be supplied to someone aged 18 or over.</p>'
    )
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toEqual({ type: 'paragraph', text: expect.stringContaining('rosé still wine') })
  })
})
