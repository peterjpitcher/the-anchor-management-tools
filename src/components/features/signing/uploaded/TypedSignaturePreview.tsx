import { SIGNATURE_FONT_LINE_HEIGHT, SIGNATURE_HEIGHT_FRACTION } from '@/lib/signing/uploads/fit'
import { cn } from '@/lib/utils'
import { FittedText } from './FittedText'

export interface TypedSignaturePreviewProps {
  /** The name as typed. Empty shows `placeholder`. */
  name: string
  placeholder?: string
  className?: string
  /**
   * Fill the box this sits in (which must be positioned) the way the finished PDF will: about 75%
   * of the box's height, shrunk only as far as the whole name needs to fit its width. Without it
   * the size comes from `className`.
   */
  fitToBox?: boolean
}

/**
 * A typed name in the handwriting font ("Signing Script", Allura), the same font file the finished
 * PDF embeds, so what the signer previews is what is stamped. Colour comes from the caller.
 */
export function TypedSignaturePreview({
  name,
  placeholder = 'Your name',
  className,
  fitToBox = false,
}: TypedSignaturePreviewProps): React.JSX.Element {
  const text = name.trim() || placeholder
  if (fitToBox) {
    return (
      <FittedText
        text={text}
        testId="typed-signature"
        align="center"
        clip={false}
        className={cn('font-signing', className)}
        heightFraction={SIGNATURE_HEIGHT_FRACTION}
        lineHeight="normal"
        lineHeightPerUnit={SIGNATURE_FONT_LINE_HEIGHT}
      />
    )
  }
  return (
    <span data-testid="typed-signature" className={cn('font-signing leading-tight', className)}>
      {text}
    </span>
  )
}
