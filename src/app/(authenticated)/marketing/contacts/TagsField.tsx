'use client'

import { useMemo } from 'react'

import { Button, Input } from '@/ds'
import type { MarketingTagCount } from '@/types/marketing'

import { parseTagList } from './contact-email'

interface TagsFieldProps {
  value: string
  onChange: (value: string) => void
  /** Tags already on the contact list, most used first, offered as one-tap suggestions. */
  knownTags: MarketingTagCount[]
  error?: string
}

/** How many suggestions show at once, so a long tag list does not swamp the dialog. */
const MAX_SUGGESTIONS = 8

/**
 * The comma-separated tags field on Add and Edit, with the existing tags offered underneath.
 *
 * Tags decide who a campaign goes to, so a near-miss ("Christmas" beside "christmas ") quietly
 * splits an audience. Suggestions match the word being typed, and a new tag can still be typed
 * in full.
 */
export function TagsField({ value, onChange, knownTags, error }: TagsFieldProps) {
  const suggestions = useMemo(() => {
    // Everything before the last comma is settled; the text after it is the word being typed.
    const lastComma = value.lastIndexOf(',')
    const chosen = new Set(parseTagList(value.slice(0, lastComma + 1)).map((tag) => tag.toLowerCase()))
    const partial = value.slice(lastComma + 1).trim().toLowerCase()
    return [...knownTags]
      .sort((left, right) => right.count - left.count)
      .filter((entry) => {
        const tag = entry.tag.toLowerCase()
        return !chosen.has(tag) && tag !== partial && (!partial || tag.startsWith(partial))
      })
      .slice(0, MAX_SUGGESTIONS)
  }, [knownTags, value])

  function addTag(tag: string) {
    const lastComma = value.lastIndexOf(',')
    const head = lastComma === -1 ? '' : value.slice(0, lastComma + 1)
    const kept = parseTagList(head)
    onChange([...kept, tag].join(', ') + ', ')
  }

  return (
    <div className="space-y-2">
      <Input
        label="Tags"
        hint="Separate tags with commas. Tags decide who a campaign goes to."
        value={value}
        error={error}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
        fullWidth
      />
      {suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" aria-label="Existing tags">
          <span className="text-xs text-text-muted">Existing tags:</span>
          {suggestions.map((entry) => (
            <Button
              key={entry.tag}
              type="button"
              size="sm"
              variant="secondary"
              aria-label={`Add tag ${entry.tag}`}
              onClick={() => addTag(entry.tag)}
            >
              {entry.tag}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}
