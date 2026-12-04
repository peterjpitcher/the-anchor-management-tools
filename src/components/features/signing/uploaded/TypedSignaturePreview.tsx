import { cn } from '@/lib/utils'

export interface TypedSignaturePreviewProps {
  /** The name as typed. Empty shows `placeholder`. */
  name: string
  placeholder?: string
  className?: string
}

/**
 * A typed name in the handwriting font ("Signing Script", Allura), the same font file the finished
 * PDF embeds, so what the signer previews is what is stamped. Colour and size come from the caller.
 */
export function TypedSignaturePreview({
  name,
  placeholder = 'Your name',
  className,
}: TypedSignaturePreviewProps): React.JSX.Element {
  const text = name.trim()
  return (
    <span data-testid="typed-signature" className={cn('font-signing leading-tight', className)}>
      {text || placeholder}
    </span>
  )
}
