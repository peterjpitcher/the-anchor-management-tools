// Plain text from the voucher system's stored HTML: entities decoded, entitlement markup read as blocks.
// Used by the receipt printer routes (src/lib/vouchers/slip.ts) and the website's terms route, which both
// send plain text. No dependency: the stored text only ever carries the entities listed here (migration
// 20260802000004) plus structural ones in entitlement_html.

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  pound: '£',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  eacute: 'é',
  hellip: '…',
  middot: '·',
  ndash: '–',
}

const ENTITY_PATTERN = /&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi

/**
 * Decodes HTML entities in one pass, so `&amp;pound;` becomes `&pound;` and not `£`. An entity this
 * list does not know is left as it was written rather than guessed.
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(ENTITY_PATTERN, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return whole
      }
      return String.fromCodePoint(code)
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

/** Removes every tag, then decodes: `&lt;b&gt;` in the source stays the text "<b>", it is never read as a tag. */
export function htmlToPlainText(html: string): string {
  const withoutTags = html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim()
}

export type EntitlementBlock = { type: 'paragraph'; text: string } | { type: 'list'; items: string[] }

/**
 * Reads a type's entitlement_html into blocks: `<p>` is a paragraph, `<ul><li>` a list, any other tag
 * is dropped and its text kept. Text with no `<p>` or `<ul>` at all becomes one paragraph.
 */
export function parseEntitlementHtml(html: string): EntitlementBlock[] {
  const blocks: EntitlementBlock[] = []
  const pattern = /<(p|ul)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi
  let matched = false
  for (const match of html.matchAll(pattern)) {
    matched = true
    const inner = match[2] ?? ''
    if (match[1].toLowerCase() === 'p') {
      const text = htmlToPlainText(inner)
      if (text) blocks.push({ type: 'paragraph', text })
    } else {
      const items = Array.from(inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi))
        .map((item) => htmlToPlainText(item[1] ?? ''))
        .filter(Boolean)
      if (items.length > 0) blocks.push({ type: 'list', items })
    }
  }
  if (!matched) {
    const text = htmlToPlainText(html)
    if (text) blocks.push({ type: 'paragraph', text })
  }
  return blocks
}
