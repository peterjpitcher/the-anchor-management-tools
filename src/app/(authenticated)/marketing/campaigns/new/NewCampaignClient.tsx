'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Field,
  Fieldset,
  FileButton,
  FormFooter,
  Icon,
  Input,
  LinkButton,
  PageLayout,
  PageLoading,
  Stat,
  Textarea,
  toast,
} from '@/ds'
import {
  createMarketingCampaign,
  lintMarketingCampaignContent,
} from '@/app/actions/marketing-campaigns'
import { previewMarketingAudience } from '@/app/actions/marketing-contacts'
import type { AudiencePreview, MarketingTagCount } from '@/types/marketing'

import { MARKETING_BACK } from '../../_shared/nav'

interface NewCampaignClientProps {
  tags: MarketingTagCount[]
  canSend: boolean
}

interface ContentIssue {
  index: number | null
  type: string | null
  message: string
}

/**
 * The server flattens content problems into one sentence before returning them, so the
 * structure has to be recovered here to list them one per line. The shape it produces is
 * `Campaign content is invalid. block 3 (hero_image): url: Required; block 5 (x): ...`, built
 * by `parseCampaignContent` in `src/services/marketing-campaigns.ts`. Anything that does not
 * match falls through as a single unstructured issue rather than being dropped, so a message
 * in a shape this does not expect is still shown to the person who has to fix it.
 */
const CONTENT_ERROR_PREFIX = 'Campaign content is invalid.'

/** Whether a server error is about the content, rather than permissions or the basics. */
function isContentError(message: string): boolean {
  return message.startsWith(CONTENT_ERROR_PREFIX)
}

function parseContentIssues(message: string): ContentIssue[] {
  const prefix = CONTENT_ERROR_PREFIX
  if (!message.startsWith(prefix)) {
    return [{ index: null, type: null, message }]
  }

  const body = message.slice(prefix.length).trim()
  if (!body) return [{ index: null, type: null, message }]

  return body.split('; ').map((part) => {
    const match = part.match(/^block (\d+|\?) \((.+?)\): (.*)$/)
    if (!match) return { index: null, type: null, message: part }

    const [, rawIndex, type, detail] = match
    const index = rawIndex === '?' ? null : Number.parseInt(rawIndex ?? '', 10)
    return {
      index: Number.isFinite(index) ? (index as number) : null,
      type: type ?? null,
      message: detail ?? part,
    }
  })
}

export function NewCampaignClient({ tags, canSend }: NewCampaignClientProps) {
  const router = useRouter()

  const [name, setName] = useState('')
  const [subject, setSubject] = useState('')
  const [preheader, setPreheader] = useState('')
  const [contentJson, setContentJson] = useState('')

  const [includeTags, setIncludeTags] = useState<string[]>([])
  const [excludeTags, setExcludeTags] = useState<string[]>([])

  const [basicsErrors, setBasicsErrors] = useState<{ name?: string; subject?: string; preheader?: string }>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  // Set once the draft is saved, so the unsaved-changes guard lets the redirect through.
  const savedRef = useRef(false)

  const [issues, setIssues] = useState<ContentIssue[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [checked, setChecked] = useState(false)
  const [checking, setChecking] = useState(false)
  const [saving, setSaving] = useState(false)

  const [preview, setPreview] = useState<AudiencePreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)

  // The preview is the number a human approves before a send, so it is refreshed whenever the
  // tags change rather than only on save.
  useEffect(() => {
    let cancelled = false
    setPreviewLoading(true)

    const timer = setTimeout(async () => {
      let result: Awaited<ReturnType<typeof previewMarketingAudience>>
      try {
        result = await previewMarketingAudience({ includeTags, excludeTags })
      } catch {
        if (cancelled) return
        setPreviewLoading(false)
        setPreview(null)
        setPreviewError('Could not work out who this would reach. Refresh the page to try again.')
        return
      }
      if (cancelled) return

      setPreviewLoading(false)
      if (result.error || !result.data) {
        setPreview(null)
        setPreviewError(result.error ?? 'Could not work out who this would reach')
        return
      }
      setPreviewError(null)
      setPreview(result.data)
    }, 300)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [includeTags, excludeTags])

  // Pasted content is the expensive part to lose. Warn before a reload, a closed tab or a typed
  // address throws it away. In-app links do not fire beforeunload; Cancel is a deliberate exit.
  const dirty = Boolean(
    name.trim() || subject.trim() || preheader.trim() || contentJson.trim() || includeTags.length || excludeTags.length,
  )
  useEffect(() => {
    if (!dirty) return
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (savedRef.current) return
      event.preventDefault()
      // Older browsers need returnValue set to show the prompt.
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [dirty])

  const parseJson = useCallback((): unknown | null => {
    try {
      return JSON.parse(contentJson)
    } catch (error) {
      setIssues([
        {
          index: null,
          type: null,
          message: `That is not valid JSON. ${
            error instanceof Error ? error.message : 'Check the brackets and commas.'
          }`,
        },
      ])
      setWarnings([])
      setChecked(false)
      return null
    }
  }, [contentJson])

  async function handleCheckContent() {
    const parsed = parseJson()
    if (parsed === null) return

    setChecking(true)
    const result = await lintMarketingCampaignContent(parsed)
    setChecking(false)

    if (result.error) {
      setIssues(parseContentIssues(result.error))
      setWarnings([])
      setChecked(false)
      return
    }

    setIssues([])
    setWarnings(result.data ?? [])
    setChecked(true)
    toast.success('Content looks valid.')
  }

  async function createDraft(): Promise<string | null> {
    const nextBasicsErrors = {
      name: name.trim() ? undefined : 'Give the campaign a name.',
      subject: subject.trim() ? undefined : 'Write the subject line people will see.',
      preheader: preheader.trim() ? undefined : 'Write the preview line shown after the subject.',
    }
    setBasicsErrors(nextBasicsErrors)
    setSaveError(null)

    let parsed: unknown | null = null
    if (contentJson.trim()) {
      parsed = parseJson()
    } else {
      setIssues([{ index: null, type: null, message: 'Paste or upload the JSON content first.' }])
      setChecked(false)
    }
    if (Object.values(nextBasicsErrors).some(Boolean) || parsed === null) return null

    let result: Awaited<ReturnType<typeof createMarketingCampaign>>
    try {
      result = await createMarketingCampaign({
        name: name.trim(),
        subject: subject.trim(),
        preheader: preheader.trim(),
        content: parsed,
        audience: { includeTags, excludeTags },
      })
    } catch {
      result = { error: 'Could not reach the server. Check your connection and try again.' }
    }

    if (result.error || !result.data) {
      const message = result.error ?? 'Could not save the campaign'
      // Only content problems belong in the content issue list. A permission refusal or a
      // problem with the basics is shown where the save button is.
      if (isContentError(message)) {
        setIssues(parseContentIssues(message))
        setChecked(false)
      } else {
        setSaveError(message)
      }
      return null
    }

    setIssues([])
    return result.data.id
  }

  /**
   * Saves the draft and opens it. Scheduling lives on the campaign page, behind the preview,
   * the test send and the schedule confirmation, so nothing goes out from this form.
   */
  async function handleSaveDraft() {
    if (saving) return
    setSaving(true)
    const id = await createDraft()
    if (!id) {
      setSaving(false)
      return
    }

    savedRef.current = true
    toast.success('Draft saved. Preview it and send yourself a test before scheduling.')
    router.push(`/marketing/campaigns/${id}`)
  }

  function toggleTag(list: string[], setList: (next: string[]) => void, tag: string) {
    setList(list.includes(tag) ? list.filter((item) => item !== tag) : [...list, tag])
  }

  async function handleJsonFile(file: File) {
    const text = await file.text()
    setContentJson(text)
    setChecked(false)
    setIssues([])
    setWarnings([])
  }

  return (
    <PageLayout
      title="New Campaign"
      subtitle="Paste the content and choose who it goes to, then preview and schedule the draft"
      backButton={MARKETING_BACK}
      containerSize="md"
    >
        <Card>
          <CardHeader
            title="The Basics"
            subtitle="The subject and preheader are what people see in their inbox"
          />
          <CardBody>
            <div className="space-y-4">
              <Input
                label="Campaign name"
                hint="For staff only. Nobody outside sees this."
                required
                value={name}
                error={basicsErrors.name}
                onChange={(event) => {
                  setName(event.target.value)
                  setBasicsErrors((prev) => ({ ...prev, name: undefined }))
                }}
                fullWidth
              />
              <Input
                label="Subject line"
                required
                value={subject}
                error={basicsErrors.subject}
                onChange={(event) => {
                  setSubject(event.target.value)
                  setBasicsErrors((prev) => ({ ...prev, subject: undefined }))
                }}
                fullWidth
              />
              <Input
                label="Preheader"
                hint="The preview line after the subject. Around 85 characters reads best."
                required
                value={preheader}
                error={basicsErrors.preheader}
                onChange={(event) => {
                  setPreheader(event.target.value)
                  setBasicsErrors((prev) => ({ ...prev, preheader: undefined }))
                }}
                fullWidth
              />
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Content"
            subtitle="Written as a JSON content file, then pasted or uploaded here"
          />
          <CardBody>
            <div className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <FileButton
                  variant="secondary"
                  accept=".json,application/json"
                  icon={<Icon name="upload" size={14} />}
                  onFiles={(files) => void handleJsonFile(files[0])}
                >
                  Upload a JSON File
                </FileButton>
                <Button
                  variant="secondary"
                  onClick={handleCheckContent}
                  loading={checking}
                  disabled={!contentJson.trim()}
                >
                  Check Content
                </Button>
              </div>

              <Field
                label="Or paste the JSON here"
                hint="The blocks are fixed layouts. Anything the renderer does not recognise is listed below rather than silently dropped."
              >
                <Textarea
                  value={contentJson}
                  onChange={(event) => {
                    setContentJson(event.target.value)
                    setChecked(false)
                  }}
                  rows={14}
                  className="font-mono text-xs"
                  spellCheck={false}
                  fullWidth
                />
              </Field>

              {issues.length > 0 && (
                <Alert tone="danger" title="This content cannot be used yet">
                  <ul className="space-y-2">
                    {issues.map((issue, position) => (
                      <li key={`${issue.index ?? 'x'}-${position}`} className="min-w-0">
                        <span className="font-medium">
                          {issue.index === null ? 'Content' : `Block ${issue.index}`}
                          {issue.type ? ` (${issue.type})` : ''}
                        </span>
                        {': '}
                        <span className="break-words">{issue.message}</span>
                      </li>
                    ))}
                  </ul>
                </Alert>
              )}

              {checked && warnings.length > 0 && (
                <Alert tone="warning" title="Worth a second look">
                  <ul className="list-disc space-y-1 pl-5">
                    {warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                  <p className="mt-2 text-sm">None of these stop you sending.</p>
                </Alert>
              )}

              {checked && warnings.length === 0 && (
                <Alert tone="success" title="Content is valid">
                  Every block is recognised and its details are complete.
                </Alert>
              )}
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Who It Goes To"
            subtitle="Pick tags to include, or leave them all unpicked to reach every eligible contact"
          />
          <CardBody>
            <div className="space-y-4">
              <Fieldset legend="Include these tags">
                {tags.length === 0 ? (
                  <p className="text-sm text-text-muted">
                    No tags yet. Add tags to contacts first, or leave this empty to reach
                    everyone who is eligible.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {tags.map((tag) => (
                      <Button
                        key={`include-${tag.tag}`}
                        type="button"
                        size="sm"
                        variant={includeTags.includes(tag.tag) ? 'primary' : 'secondary'}
                        aria-pressed={includeTags.includes(tag.tag)}
                        onClick={() => toggleTag(includeTags, setIncludeTags, tag.tag)}
                      >
                        {tag.tag} ({tag.count})
                      </Button>
                    ))}
                  </div>
                )}
              </Fieldset>

              <Fieldset
                legend="Leave out these tags"
                hint="Anyone with one of these tags is removed, even if an include tag matched."
              >
                {tags.length === 0 ? (
                  <p className="text-sm text-text-muted">No tags yet.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {tags.map((tag) => (
                      <Button
                        key={`exclude-${tag.tag}`}
                        type="button"
                        size="sm"
                        variant={excludeTags.includes(tag.tag) ? 'danger' : 'secondary'}
                        aria-pressed={excludeTags.includes(tag.tag)}
                        onClick={() => toggleTag(excludeTags, setExcludeTags, tag.tag)}
                      >
                        {tag.tag}
                      </Button>
                    ))}
                  </div>
                )}
              </Fieldset>

              <Card variant="secondary">
                {previewLoading ? (
                  <PageLoading inline label="Working out who this reaches" className="py-4" />
                ) : previewError ? (
                  <Alert tone="warning" title="Could not count the audience">
                    {previewError}
                  </Alert>
                ) : preview ? (
                  <div className="space-y-3">
                    <Stat label="Contacts who would get this" value={preview.eligibleCount} />
                    <div className="flex flex-wrap gap-2">
                      <Badge tone="neutral">
                        Not marked eligible: {preview.excludedCounts.notEligible}
                      </Badge>
                      <Badge tone="neutral">
                        Unsubscribed: {preview.excludedCounts.unsubscribed}
                      </Badge>
                      <Badge tone="neutral">
                        Do not contact: {preview.excludedCounts.doNotContact}
                      </Badge>
                      <Badge tone="neutral">
                        Suppressed: {preview.excludedCounts.suppressed}
                      </Badge>
                    </div>
                    {preview.eligibleCount === 0 && (
                      <Alert tone="warning" title="Nobody would get this">
                        Either no contact carries these tags, or the ones who do are not marked
                        eligible yet.
                      </Alert>
                    )}
                  </div>
                ) : null}
              </Card>
            </div>
          </CardBody>
        </Card>

        {saveError && (
          <Alert tone="danger" title="The campaign was not saved">
            <span className="break-words">{saveError}</span>
          </Alert>
        )}

        <FormFooter
          start={
            canSend
              ? 'Saved as a draft. Preview it, send yourself a test and schedule it on the next page.'
              : 'Saved as a draft. Scheduling it needs the marketing send permission.'
          }
        >
          <LinkButton href={MARKETING_BACK.href} variant="secondary">
            Cancel
          </LinkButton>
          <Button variant="primary" onClick={handleSaveDraft} loading={saving}>
            Create Campaign
          </Button>
        </FormFooter>
    </PageLayout>
  )
}
