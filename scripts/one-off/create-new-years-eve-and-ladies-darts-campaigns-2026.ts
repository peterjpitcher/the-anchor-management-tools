/**
 * Creates the guest marketing emails for New Year's Eve 2026 and Ladies Darts Night in
 * January 2027, and optionally schedules them.
 *
 * Dry run by default: validates and renders both campaigns, prints the proposed send slots and
 * writes an HTML preview per campaign when CAMPAIGN_PREVIEW_DIR is set. The dry run reads the
 * audience count and ends on the safety guard without writing anything.
 *
 *   RUN_EVENT_CAMPAIGNS_MUTATION=true   creates each one as a draft
 *   SCHEDULE_EVENT_CAMPAIGNS=true       also schedules the drafts (needs the flag above)
 *
 * Both sends are Mondays at 10:00 London, in winter time (+00:00). Running the create step twice
 * makes a second pair of drafts.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { config } from 'dotenv'

config({ path: '.env.local' })

import { collectDestinationUrls, renderCampaignHtml } from '@/lib/email/marketing/render'
import { lintMarketingContent, marketingContentSchema, validateMarketingContent } from '@/lib/email/marketing/registry'
import { assertScriptMutationAllowed } from '@/lib/script-mutation-safety'
import { createCampaign, scheduleCampaign } from '@/services/marketing-campaigns'
import { previewAudience } from '@/services/marketing-contacts'

interface CampaignPlan {
  file: string
  name: string
  utmCampaign: string
  /** London wall-clock time with an explicit offset. */
  scheduledFor: string
}

const PLANS: CampaignPlan[] = [
  {
    file: 'new-years-eve-party-2026-guests.json',
    name: "New Year's Eve Party - guests - 31 Dec 2026",
    utmCampaign: 'new-years-eve-party-2026-12-31',
    scheduledFor: '2026-12-28T10:00:00+00:00',
  },
  {
    file: 'ladies-darts-night-january-2027-guests.json',
    name: 'Ladies Darts Night - guests - January 2027',
    utmCampaign: 'ladies-darts-night-january-2027',
    scheduledFor: '2027-01-04T10:00:00+00:00',
  },
]

const CAMPAIGN_DIR = path.join(process.cwd(), 'src/lib/email/marketing/campaigns')
const OWNER_USER_ID = 'b44dd268-7c66-4163-8ff3-cc962b2d528c'

const LONDON = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  weekday: 'short',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

async function main(): Promise<void> {
  const previewDir = process.env.CAMPAIGN_PREVIEW_DIR
  const preview = await previewAudience({ audienceType: 'customer' })
  console.warn(`Guest audience: ${preview.eligibleCount} eligible\n`)

  const prepared = PLANS.map((plan) => {
    const content = marketingContentSchema.parse(
      JSON.parse(readFileSync(path.join(CAMPAIGN_DIR, plan.file), 'utf8')),
    )

    const issues = validateMarketingContent(content)
    if (issues.length > 0) {
      throw new Error(
        `${plan.file} is invalid:\n${issues.map((i) => `  [${i.index}] ${i.type}: ${i.message}`).join('\n')}`,
      )
    }

    const html = renderCampaignHtml(content)
    const warnings = lintMarketingContent(content)
    const urls = collectDestinationUrls(content)

    if (previewDir) {
      writeFileSync(path.join(previewDir, plan.file.replace(/\.json$/, '.html')), html, 'utf8')
    }

    console.warn(plan.name)
    console.warn(`  subject   ${content.title}`)
    console.warn(`  preheader ${content.preheader.length} chars`)
    console.warn(`  blocks    ${content.blocks.length}, ${html.length} bytes, ${urls.length} links`)
    console.warn(`  sends     ${LONDON.format(new Date(plan.scheduledFor))} London`)
    console.warn(`  warnings  ${warnings.length === 0 ? 'none' : warnings.join(' | ')}`)

    return { plan, content }
  })

  assertScriptMutationAllowed({
    scriptName: 'create-new-years-eve-and-ladies-darts-campaigns-2026',
    envVar: 'RUN_EVENT_CAMPAIGNS_MUTATION',
  })

  const shouldSchedule = process.env.SCHEDULE_EVENT_CAMPAIGNS === 'true'

  for (const { plan, content } of prepared) {
    const campaign = await createCampaign(
      {
        name: plan.name,
        subject: content.title,
        preheader: content.preheader,
        content,
        audienceType: 'customer',
        utmCampaign: plan.utmCampaign,
      },
      OWNER_USER_ID,
    )
    console.warn(`\nDraft ${campaign.id}  ${plan.name}`)

    if (shouldSchedule) {
      const result = await scheduleCampaign(campaign.id, plan.scheduledFor, OWNER_USER_ID)
      console.warn(`  scheduled for ${result.campaign.scheduledFor}, ${result.approvedRecipientCount} recipients`)
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
