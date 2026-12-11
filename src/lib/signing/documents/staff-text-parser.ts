/**
 * Reads the held wording (markdown) of the staff handbook, privacy notice and alcohol sales
 * authorisation into sections and points, so the text can be replaced wholesale later.
 *
 * Recognised: a leading `# Title` line (skipped: the generator prints its own title),
 * `## N. Title` headings, `N.N text` points, and `- ` bullets. Anything else is kept, never
 * dropped: before the first heading it goes to `preamble`, after it to the current section as an
 * unlabelled paragraph. A line indented under a point continues that point. Pure.
 */

export interface TextPoint {
  /** "3.2", or null for an unnumbered paragraph or bullet. */
  label: string | null
  text: string
  bullet?: boolean
}

export interface TextSection {
  /** "3", or null where the heading has no number. */
  number: string | null
  title: string
  points: TextPoint[]
}

export interface ParsedText {
  title: string | null
  preamble: string[]
  sections: TextSection[]
}

const HEADING = /^##\s+(?:(\d+)\.\s+)?(.+?)\s*$/
const POINT = /^(\d+\.\d+)\s+(.+)$/
const BULLET = /^[-*]\s+(.+)$/

export function parseStaffText(markdown: string): ParsedText {
  const parsed: ParsedText = { title: null, preamble: [], sections: [] }
  let section: TextSection | null = null
  let last: TextPoint | null = null
  let sawBody = false

  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd()
    if (!line.trim()) {
      last = null
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      section = { number: heading[1] ?? null, title: heading[2], points: [] }
      parsed.sections.push(section)
      last = null
      sawBody = true
      continue
    }
    if (!sawBody && !parsed.title && /^#\s+/.test(line)) {
      parsed.title = line.replace(/^#\s+/, '').trim()
      continue
    }
    if (/^#\s+/.test(line) && !section) continue
    const text = line.trim()
    const point = POINT.exec(text)
    const bullet = BULLET.exec(text)
    let next: TextPoint
    if (/^\s/.test(line) && last) {
      // An indented line carries on the point above it.
      last.text = `${last.text} ${text}`
      continue
    } else if (point) next = { label: point[1], text: point[2] }
    else if (bullet) next = { label: null, text: bullet[1], bullet: true }
    else next = { label: null, text }
    if (section) {
      section.points.push(next)
      last = next
    } else {
      parsed.preamble.push(text)
      last = null
    }
  }
  return parsed
}
