'use client'

import { IconButton, toast } from '@/ds'
import { Icon } from '@/ds/icons'

// Small formatters and controls shared by the event detail page and its tabs.

export function formatStatusLabel(status: string | null | undefined): string {
  if (!status) return 'Unknown'
  return status.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

export function formatCurrency(amount: number | null | undefined): string {
  if (amount === null || amount === undefined) return '-'
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(amount)
}

function copyToClipboard(text: string, label: string): void {
  navigator.clipboard.writeText(text).then(
    () => toast.success(`${label} copied to clipboard`),
    () => toast.error('Failed to copy to clipboard'),
  )
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="sm"
      onClick={() => copyToClipboard(text, label)}
      icon={<Icon name="copy" size={14} />}
      // Icon-only buttons are named in sentence case ("Copy booking URL").
      label={`Copy ${label.replace(/^\w/, (first) => first.toLowerCase())}`}
      className="text-text-muted hover:text-text"
    />
  )
}
