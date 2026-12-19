import { Icon } from '../icons'
import { cn } from '@/lib/utils'

type Rgb = [number, number, number]

/** How much of the label colour the chip's background carries over white (the old `${color}20`). */
const TINT = 0x20 / 255
/** WCAG AA for small text. */
const MIN_CONTRAST = 4.5
/** Used when a saved colour cannot be read: the DS muted text and neutral surface. */
const FALLBACK = { background: 'var(--color-surface-2)', foreground: 'var(--color-text-muted)' }

function parseColour(value: string | null | undefined): Rgb | null {
  if (!value) return null
  let hex = value.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split('').map((c) => c + c).join('')
  if (!/^[0-9a-f]{6}$/i.test(hex)) return null
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb
}

function channelLuminance(channel: number): number {
  const c = channel / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b)
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [light, dark] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

function mix(colour: Rgb, toward: Rgb, amount: number): Rgb {
  return colour.map((c, i) => Math.round(c + (toward[i] - c) * amount)) as Rgb
}

const rgb = ([r, g, b]: Rgb) => `rgb(${r}, ${g}, ${b})`

/**
 * The chip's colours for a saved label colour. The background is a pale tint of the colour; the
 * text is the colour itself when it reads on that tint, otherwise the colour darkened just enough
 * to reach 4.5:1 (so a yellow label gets a deep amber text, not unreadable yellow on cream).
 */
export function labelChipColours(colour: string | null | undefined): { background: string; foreground: string } {
  const base = parseColour(colour)
  if (!base) return FALLBACK
  const white: Rgb = [255, 255, 255]
  const black: Rgb = [0, 0, 0]
  const background = mix(white, base, TINT)
  let foreground = base
  for (let step = 1; step <= 20 && contrastRatio(foreground, background) < MIN_CONTRAST; step += 1) {
    foreground = mix(base, black, step * 0.05)
  }
  return { background: rgb(background), foreground: rgb(foreground) }
}

export interface LabelChipProps {
  /** The label's name. */
  name: string
  /** The label's saved colour (hex, as staff picked it). An unreadable value draws a neutral chip. */
  color?: string | null
  /** Marks a label the system applied, shown as "(auto)" after the name. */
  autoAssigned?: boolean
  /** Shows a small remove button, named "Remove <name>". */
  onRemove?: () => void
  /** Disables the remove button, for example while a removal is saving. */
  removing?: boolean
  /** `sm` for dense lists (tables), `md` (default) beside a heading or in a card. */
  size?: 'sm' | 'md'
  className?: string
}

/** A customer label drawn in its own colour, with text that always meets contrast. */
export function LabelChip({
  name,
  color,
  autoAssigned = false,
  onRemove,
  removing = false,
  size = 'md',
  className,
}: LabelChipProps) {
  const { background, foreground } = labelChipColours(color)

  return (
    <span
      className={cn(
        'inline-flex items-center rounded-pill text-xs font-medium',
        size === 'sm' ? 'gap-0.5 px-2 py-0.5' : 'gap-1 px-3 py-1',
        className,
      )}
      style={{ backgroundColor: background, color: foreground }}
    >
      <Icon name="tag" size={12} />
      {name}
      {autoAssigned && <span className="opacity-80">(auto)</span>}
      {onRemove && (
        // A plain button: even a small DS IconButton is a full button height, taller than the
        // chip on desktop. (On phones the global touch floor in globals.css gives every button
        // 44px, this one included.)
        <button
          type="button"
          onClick={onRemove}
          disabled={removing}
          aria-label={`Remove ${name}`}
          className="rounded-full hover:opacity-70 disabled:opacity-50 focus-visible:outline-hidden focus-visible:shadow-ring"
        >
          <Icon name="x" size={12} className="block" />
        </button>
      )}
    </span>
  )
}
