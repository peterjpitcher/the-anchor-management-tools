import { PrivateBookingWithDetails, PrivateBookingItem } from '@/types/private-bookings'
import { STAFF } from '@/lib/brand/palette'
import { formatDateFull, formatTime12Hour } from '@/lib/dateUtils'
import { isBookingDateTbd } from '@/lib/private-bookings/tbd-detection'
import { resolveAccessTimes } from '@/lib/private-bookings/access-times'
import { computeBookingMoney, itemLineTotal } from '@/lib/private-bookings/vat'
import {
  GROUP_LABELS,
  GROUP_ORDER,
  NOT_RECORDED,
  cateringZeroPriceQualifier,
  discountPhrase,
  itemDisplayName,
  itemGroup,
  quantityWording,
  toNum,
} from '@/lib/private-bookings/item-labels'
import { logger } from '@/lib/logger'
import { bookingNeedsWaiver } from '@/lib/private-bookings/waiver-status'
import { initialsSlot, signatureSlot } from '@/lib/signing/signature-slots'

/** Signature slot keys, used when the contract is rendered for signing online. */
export const CONTRACT_SLOT_HOST = 'contract:host'
export const CONTRACT_SLOT_ANCHOR = 'contract:anchor'
export const WAIVER_SLOT_ORGANISER = 'waiver:organiser'

export interface ContractData {
  booking: PrivateBookingWithDetails
  logoUrl?: string
  /** Version recorded against the booking for this generation — rendered in the page footer. */
  contractVersion?: number
  /**
   * Print signature slots where the signature lines are (src/lib/signing/signature-slots.ts),
   * for a contract that will be signed online. Off for the printed contract, whose output is
   * unchanged: blank lines to sign by hand, and initials boxes in each footer.
   */
  signingSlots?: boolean
  companyDetails?: {
    name: string
    registrationNumber?: string
    vatNumber?: string
    address: string
    phone: string
    email: string
    privacyNoticeUrl?: string
  }
}

// Canonical company details (SOP rewording pack §30). Used when the caller does not
// supply companyDetails; callers may override individual values.
// The trading name is "The Anchor", never "The Anchor Pub" (website SSOT §1), and it matches
// CONTRACT_COMPANY_DETAILS in private-bookings/contract-lifecycle.ts. Every mention of the trader
// in the document below reads company.name, so the contract can only name it one way.
const DEFAULT_COMPANY_DETAILS = {
  name: 'Orange Jelly Limited trading as The Anchor',
  registrationNumber: '10537179',
  vatNumber: 'GB 315 2036 47',
  address: 'The Anchor, Horton Road, Stanwell Moor Village, Surrey, TW19 6AQ',
  phone: '01753 682707',
  email: 'manager@the-anchor.pub',
  privacyNoticeUrl: 'https://www.the-anchor.pub/privacy-policy'
} as const

// The "Bring Your Own Food" catering package (see
// supabase/migrations/20260405120000_standardise_catering_options.sql). When a booking
// includes this package, the optional self-catering and outside food responsibility
// agreement annex is appended to the contract. Matched by fixed id first, with a name
// fallback so a re-seeded or renamed package (different id, similar name) still
// triggers the annex.
const BYO_FOOD_PACKAGE_ID = '9fdbf82b-6717-4bff-8af6-8865cb5bfe21'

// Name patterns that indicate a self-catered event. Deliberately broad: a re-seeded
// package renamed to e.g. "Self-Catering" or "BYO Buffet" must still append the waiver.
const SELF_CATERING_NAME_PATTERNS: readonly RegExp[] = [
  /bring your own/,
  /self[\s-]?cater/,
  /\bbyo\b/
]

// Exported for unit tests. True when a catering package name reads as self-catering.
export function matchesSelfCateringPackageName(name: string | null | undefined): boolean {
  const normalised = (name || '').trim().toLowerCase()
  if (!normalised) return false
  return SELF_CATERING_NAME_PATTERNS.some((pattern) => pattern.test(normalised))
}

/**
 * True when the booking's items include a catering package that requires the
 * self-catering / outside food responsibility annex. Flag-first
 * (catering_packages.requires_waiver, SOP §21); the fixed package id and name
 * patterns remain as fallbacks for rows created before the flag existed.
 * Shared with the contract lifecycle so the "waiver sent" stamp uses the same
 * detection as the rendered document.
 */
export function bookingRequiresWaiverAnnex(booking: {
  id?: string
  outside_food?: boolean | null
  items?: PrivateBookingItem[] | null
}): boolean {
  // The "Outside food" tick on the booking is itself the statement that outside food is coming.
  // It counted for nothing here until 13 October 2026, so a booking with the tick and no
  // self-catering package printed a contract with no annex (src/lib/private-bookings/waiver-status.ts).
  // The tick and the requires_waiver flag are the one shared rule (bookingNeedsWaiver), so the
  // annex, the waiver status and the chasing can never disagree on those inputs.
  if (bookingNeedsWaiver(booking)) return true
  return (booking.items || []).some((item: PrivateBookingItem) => {
    if (item.item_type !== 'catering') return false
    if (item.package?.id === BYO_FOOD_PACKAGE_ID) return true
    if (matchesSelfCateringPackageName(item.package?.name)) {
      // The name reads as self-catering but neither the waiver flag nor the
      // known package id matched — the seeded data has probably drifted. Warn
      // so requires_waiver / BYO_FOOD_PACKAGE_ID get updated.
      logger.warn('Self-catering waiver matched by package name, not by known package id', {
        metadata: {
          bookingId: booking.id || null,
          packageId: item.package?.id || null,
          packageName: item.package?.name || null
        }
      })
      return true
    }
    return false
  })
}

export function generateContractHTML(data: ContractData): string {
  const { booking, logoUrl, companyDetails, contractVersion } = data
  const signingSlots = data.signingSlots === true

  // ---- helpers ----
  const formatDate = (date: string | null) => formatDateFull(date)
  const formatTime = (time: string | null) => formatTime12Hour(time)
  const formatCurrency = (amount: number) => `£${amount.toFixed(2)}`
  const escapeHtml = (value: string) =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  const round2 = (n: number) => Math.round(n * 100) / 100

  // ---- company details (rewording pack §30 — consistent everywhere) ----
  const company = {
    name: escapeHtml(companyDetails?.name || DEFAULT_COMPANY_DETAILS.name),
    registrationNumber: escapeHtml(companyDetails?.registrationNumber || DEFAULT_COMPANY_DETAILS.registrationNumber),
    vatNumber: escapeHtml(companyDetails?.vatNumber || DEFAULT_COMPANY_DETAILS.vatNumber),
    address: escapeHtml(companyDetails?.address || DEFAULT_COMPANY_DETAILS.address),
    phone: escapeHtml(companyDetails?.phone || DEFAULT_COMPANY_DETAILS.phone),
    email: escapeHtml(companyDetails?.email || DEFAULT_COMPANY_DETAILS.email),
    privacyNoticeUrl: escapeHtml(companyDetails?.privacyNoticeUrl || DEFAULT_COMPANY_DETAILS.privacyNoticeUrl)
  }

  // ---- financial calculations (rewording pack §31) ----
  // Stored unit prices are NET (owner-confirmed). Customer-facing totals must be
  // VAT-inclusive with the VAT element disclosed — computeBookingMoney owns the maths.
  const items = booking.items || []
  const money = computeBookingMoney(items, booking.discount_type, booking.discount_amount)

  // Original net price before any discounts (item-level or booking-level)
  const originalNet = items.reduce((sum: number, item: PrivateBookingItem) => {
    const qty = typeof item.quantity === 'string' ? parseFloat(item.quantity) : item.quantity
    const price = typeof item.unit_price === 'string' ? parseFloat(item.unit_price) : item.unit_price
    return sum + ((qty || 0) * (price || 0))
  }, 0)
  const discountTotal = Math.max(0, round2(originalNet - money.discountedNet))

  // ---- extract details ----
  const ref = `PB-${booking.id.slice(0, 8).toUpperCase()}`
  const customerName = booking.customer_full_name || booking.customer_name || 'To be confirmed'
  const isTbd = isBookingDateTbd(booking)
  const eventDate = isTbd ? 'Date to be confirmed' : formatDate(booking.event_date)
  const startTime = isTbd ? 'To be confirmed' : formatTime(booking.start_time)
  const rawEndTime = formatTime(booking.end_time || null)
  const endTime = booking.end_time && booking.end_time_next_day ? `${rawEndTime} (+1 day)` : rawEndTime
  const eventType = booking.event_type || 'To be confirmed'
  const guestCount = booking.guest_count || 'To be confirmed'

  // Access times. The terms promise an hour either side unless the booking says
  // otherwise, so the contract now prints what this booking actually grants
  // rather than leaving the host to infer it. A time that falls on another day
  // is labelled, because "01:00" alone would be read as the same morning.
  const access = resolveAccessTimes(booking)
  const accessLabel = (window: { time: string | null; isDefault: boolean; dayOffset: number }) => {
    if (isTbd || !window.time) return 'To be confirmed'
    const dayNote =
      window.dayOffset > 0 ? ' (+1 day)' : window.dayOffset < 0 ? ' (day before)' : ''
    const source = window.isDefault ? ' (standard hour)' : ''
    return `${formatTime(window.time)}${dayNote}${source}`
  }
  const setupAccess = accessLabel(access.setup)
  const cleardownAccess = accessLabel(access.cleardown)
  // deposit_amount can be NULL in the database (e.g. venue-hosted events that are
  // exempt from deposit rules). Never invent an amount here — a NULL/0 deposit renders
  // as "No deposit required". The £250 default belongs on the booking form only.
  const rawDepositAmount =
    typeof booking.deposit_amount === 'string' ? parseFloat(booking.deposit_amount) : booking.deposit_amount
  const depositAmount = Number.isFinite(rawDepositAmount) ? Number(rawDepositAmount) : 0
  const depositRequired = depositAmount > 0
  const eventPriceGross = money.grossTotal
  const appliedDepositAmount = booking.invoice_id && booking.invoice_deposit_treatment === 'deducted'
    ? Number(booking.applied_deposit_amount ?? 0)
    : 0
  const depositApplied = appliedDepositAmount > 0
  const separateDepositAmount = depositApplied ? 0 : depositAmount
  const eventPaidAmount = round2((booking.payments ?? []).reduce(
    (sum: number, payment: { amount: number }) => sum + Number(payment.amount), 0,
  ) + appliedDepositAmount)
  const eventOutstanding = Math.max(0, round2(eventPriceGross - eventPaidAmount))
  const totalToPay = round2(eventPriceGross + separateDepositAmount)

  // Balance-due date — the stored column is the single source of truth. The contract
  // never computes its own date: a stored date wins even over a stale TBD marker,
  // and a null column renders as "To be confirmed" rather than an invented deadline.
  let balanceDueDate = 'To be confirmed'
  if (booking.balance_due_date) {
    balanceDueDate = formatDate(booking.balance_due_date)
  } else if (isTbd) {
    balanceDueDate = 'To be confirmed (date TBD)'
  }

  // ---- pre-escaped / composed values ----
  const clean = (value?: string | null) => {
    const trimmed = (value || '').trim()
    return trimmed ? escapeHtml(trimmed) : null
  }
  const safeCustomerName = escapeHtml(customerName)
  const safeEventType = escapeHtml(eventType)
  const safePhone = booking.contact_phone ? escapeHtml(booking.contact_phone) : '&mdash;'
  const safeEmail = booking.contact_email ? escapeHtml(booking.contact_email) : '&mdash;'
  // Operational details carried over from the booking — rendered only when present so the
  // fixed-height page fill is unaffected for bookings that have none.
  const safeSpecialRequirements = clean(booking.special_requirements)
  const safeAccessibilityNeeds = clean(booking.accessibility_needs)
  const safeContractNote = clean(booking.contract_note)
  const generatedDate = formatDate(new Date().toISOString())
  const eventDateTime = isTbd
    ? 'Date to be confirmed'
    : `${eventDate}${startTime && startTime !== 'TBC' ? `, ${startTime}&ndash;${endTime}` : ''}`
  const logo = logoUrl ? encodeURI(logoUrl) : '/logo-black.png'
  const venue = company.address

  // ---- deposit-dependent fragments ----
  // When no deposit is stored the contract must not demand one; wording stays calm.
  const depositBoxHtml = depositApplied
    ? `<div class="deposit-box">
              <span class="db-l">Deposit applied to invoice</span>
              <span class="db-r">${formatCurrency(appliedDepositAmount)}</span>
              <small>The deposit has been applied towards the event price at the operator's instruction. It is not an additional amount payable or a separate refundable bond.</small>
            </div>`
    : depositRequired
    ? `<div class="deposit-box">
              <span class="db-l">Booking &amp; damage deposit</span>
              <span class="db-r">${formatCurrency(depositAmount)}</span>
              <small>${booking.deposit_paid_date
                ? `Received ${formatDate(booking.deposit_paid_date)}, so there is nothing to pay to confirm the booking.`
                : 'Status: due. Payable to confirm the booking.'} Held separately from the event price and refundable after the event, less any documented deductions.</small>
            </div>`
    : `<div class="deposit-box">
              <span class="db-l">Booking &amp; damage deposit</span>
              <span class="db-r" style="font-size:17px;">No deposit required</span>
              <small>No booking deposit is payable for this event.${booking.deposit_paid_date ? ` A deposit payment was recorded on ${formatDate(booking.deposit_paid_date)}.` : ''}</small>
            </div>`
  // Customer note (rewording pack §31)
  const depositCalloutHtml = depositApplied
    ? `<p class="callout">For this booking, ${formatCurrency(appliedDepositAmount)} of the deposit has been applied to the invoice at the operator's instruction. This recorded arrangement replaces references in these terms to that amount being held separately or excluded from the event balance. Any refund requires review against the invoice.</p>`
    : depositRequired
    ? `<p class="callout">The booking and damage deposit is separate from the event price. It cannot be used towards the event balance, bar spend, catering, entertainment, venue hire, supplier charges or any other event cost. If the event proceeds as booked, the deposit will be processed for refund within 48 hours after the event, less any documented deductions.</p>`
    : `<p class="callout">No booking and damage deposit is payable for this event. The full event balance remains payable by the due date.</p>`

  // ---- self-catering (bring your own food) detection ----
  // Flag-first (catering_packages.requires_waiver); id/name matching is a fallback.
  const hasOwnFood = bookingRequiresWaiverAnnex(booking)

  const waiverEventDetails =
    typeof booking.guest_count === 'number' && booking.guest_count > 0
      ? `${safeEventType} &middot; approx. ${booking.guest_count} guests`
      : safeEventType

  // ---- shared shell fragments ----
  const runHead = (kind: string, refHtml: string) => `
        <header class="run-head">
          <img class="run-head-logo" src="${logo}" alt="The Anchor">
          <div class="run-head-meta">
            <span class="doc-kind">${kind}</span>
            <span class="doc-ref">${refHtml}</span>
          </div>
        </header>`

  // showInitials: the multi-page contract is initialled per page; the single-page
  // self-catering annex is signed once by the organiser, so it omits the initials.
  const runFoot = (reg: string, pageLabel: string, showInitials = true) => `
        <footer class="run-foot">
          <p class="foot-reg">${reg}</p>
          <div class="foot-right">
            ${showInitials
              ? signingSlots
                ? `<span class="foot-init">${initialsSlot()}</span>`
                : '<span class="foot-init">Initials <span class="init-box"></span> <span class="init-box"></span></span>'
              : ''}
            <span class="foot-page">${pageLabel} <b class="pageno">1</b> of <b class="pagetot">1</b></span>
          </div>
        </footer>`

  const versionLine = contractVersion
    ? ` &middot; Contract version ${contractVersion} &middot; generated ${generatedDate}`
    : ''
  const regLegal = `<b>${company.name}</b> &middot; Registered in England &amp; Wales no. ${company.registrationNumber} &middot; VAT ${company.vatNumber}`
  const regFull = `<b>${company.name}</b> &middot; ${company.address} &middot; Registered in England &amp; Wales no. ${company.registrationNumber} &middot; VAT ${company.vatNumber}${versionLine}`
  const regShort = `${regLegal}${versionLine}`
  const regWaiver = `<b>${company.name}</b> &middot; Self-catering and outside food agreement &middot; Registered in England &amp; Wales no. ${company.registrationNumber} &middot; VAT ${company.vatNumber}${versionLine}`

  // ---- schedule of booked items ----
  // Rendered only when the booking has items; a zero-item booking keeps the
  // four-sheet contract exactly as it was.
  //
  // Every figure on this page is either a member of `money`, the sum of the
  // already-rounded values printed in the table, or the subtraction of two
  // figures printed on the same page. Nothing is re-derived from quantity,
  // unit_price, discount_value, discount_amount or vat_rate: doing so
  // reintroduces penny drift against the summary on page 1.

  // PostgREST does not guarantee embedded-resource order and the contract query
  // applies no .order(), so sort here. Two generations of the same booking must
  // print the same order: these documents are immutable versioned snapshots.
  const orderedItems = [...items].sort(
    (a, b) =>
      (Number(a.display_order ?? 0) - Number(b.display_order ?? 0)) ||
      String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
  )

  const printedLines = orderedItems.map((item) => round2(itemLineTotal(item)))
  const printedSubtotal = round2(printedLines.reduce((sum, n) => sum + n, 0))
  // Derived by subtraction, never computed independently: round2(N) - round2(N * f)
  // is not round2(N * (1 - f)), so an independent figure would fail to tie out.
  const bookingDiscount = round2(printedSubtotal - money.discountedNet)
  const hasBookingDiscount = bookingDiscount > 0

  // Item notes carry material contract terms, not internal shorthand: production
  // notes include "there will be an additional charge of £200 ..." (150 chars)
  // and a bar-tab restriction. An 88-character cap cut the first one off right
  // before the amount, so the sub-line is allowed to wrap to two lines and the
  // cap sits above the longest note in production. MAX_ROWS_PER_SHEET is set
  // against the resulting taller row, so this cannot overflow the sheet.
  // Truncate the raw text BEFORE escaping: slicing escaped HTML would cut an
  // entity in half (&amp; becoming &am).
  const SUB_LINE_MAX = 200
  const buildSubLine = (parts: (string | null)[]): string | null => {
    const joined = parts.filter((p): p is string => Boolean(p && p.trim())).join(' · ')
    if (!joined) return null
    const truncated = joined.length > SUB_LINE_MAX ? `${joined.slice(0, SUB_LINE_MAX - 1)}…` : joined
    return clean(truncated)
  }

  const scheduleRowHtml = (item: PrivateBookingItem): string => {
    const qty = toNum(item.quantity)
    const unitPrice = toNum(item.unit_price)
    const lineTotal = round2(itemLineTotal(item))
    const base = qty !== null && unitPrice !== null ? round2(qty * unitPrice) : 0

    const wording = quantityWording(item)
    const qualifier = cateringZeroPriceQualifier(item)
    const name = itemDisplayName(item)
    const nameHtml = escapeHtml(qualifier ? `${name} (${qualifier})` : name)

    const subLine = buildSubLine([discountPhrase(item, base, lineTotal), item.notes ?? null])

    const unitCell =
      unitPrice === null
        ? NOT_RECORDED
        : `${formatCurrency(unitPrice)}<br>${escapeHtml(wording.unitSuffix)}`

    return `
              <div class="sched-c">${nameHtml}${subLine ? `<span class="sched-sub">${subLine}</span>` : ''}</div>
              <div class="sched-c num">${escapeHtml(wording.text)}</div>
              <div class="sched-c num">${unitCell}</div>
              <div class="sched-c num">${formatCurrency(lineTotal)}</div>`
  }

  // Group in a fixed order, omitting empty groups, then flatten back to a linear
  // list of renderables so pagination can chunk them without splitting a row.
  type ScheduleEntry = { kind: 'group'; label: string } | { kind: 'row'; item: PrivateBookingItem }
  const scheduleEntries: ScheduleEntry[] = []
  for (const groupType of GROUP_ORDER) {
    const groupItems = orderedItems.filter((item) => itemGroup(item) === groupType)
    if (groupItems.length === 0) continue
    scheduleEntries.push({ kind: 'group', label: GROUP_LABELS[groupType] })
    for (const item of groupItems) scheduleEntries.push({ kind: 'row', item })
  }

  // The booking-level discount reason is printed under the discount row of the
  // tie-out (owner decision, 10 November 2026: a discount is listed with the
  // reason it was given). Staff are told in the discount form that it shows here.
  const discountReason = (booking.discount_reason ?? '').trim()
  const discountReasonHtml = hasBookingDiscount && discountReason ? clean(discountReason) : null

  const scheduleFootnotesHtml = buildScheduleFootnotes()

  // ---- pagination: fill each sheet by estimated height ----
  // Every row used to be costed as the tallest possible row (a two-line note) with
  // a flat cap of 6 per sheet, so a seventh short line went onto a sheet of its own
  // (owner report, 10 November 2026). Each entry is now costed by its own shape,
  // using the heights measured for the schedule CSS (tasks/contract-booking-items-
  // plan-2026-08-04.md, "Measured mm budget"), rounded up and with deliberately
  // pessimistic characters-per-line, so an estimate can only over-state a row.
  // `.sched-wrap` still clips rows rather than the tie-out if an estimate is ever short.
  const USABLE_HEIGHT_MM = 248.13
  const SECTION_LABEL_MM = 7.24
  const COLUMN_HEADER_MM = 8.17
  const TABLE_MARGIN_MM = 4
  const GROUP_HEADING_MM = 7.24
  // .sched-c: 2.2mm padding top and bottom, 1px rule; 11px x 1.35 per name line.
  const ROW_PADDING_MM = 4.66
  const NAME_LINE_MM = 3.93
  // .sched-sub: 0.6mm margin; 9px x 1.35 per line.
  const SUB_MARGIN_MM = 0.6
  const SUB_LINE_MM = 3.21
  // The unit cell is always two lines ("£11.67" over "each").
  const MIN_ROW_MM = ROW_PADDING_MM + 2 * NAME_LINE_MM
  // About 109mm of description column: roughly 75 characters at 11px and 90 at
  // 9px in practice. These are set lower so a long line is costed as wrapping early.
  const NAME_CHARS_PER_LINE = 55
  const SUB_CHARS_PER_LINE = 75
  // .fin-row: 1.4mm padding top and bottom, 1px rule, 11px x ~1.4 line.
  const FIN_ROW_MM = 7.9
  // .callout: 10px x 1.45 per line (5.12mm), 1.2mm padding, 4mm margin. The
  // callouts span the full 186mm content width, about 150 characters a line.
  const CALLOUT_LINE_MM = 5.12
  const CALLOUT_FIXED_MM = 5.2
  const CALLOUT_CHARS_PER_LINE = 120

  const linesFor = (text: string, perLine: number): number =>
    Math.max(1, Math.ceil(text.length / perLine))
  const plainText = (html: string): string =>
    html.replace(/<[^>]*>/g, '').replace(/&[a-z#0-9]+;/gi, 'x')

  const rowHeightMm = (item: PrivateBookingItem): number => {
    const name = itemDisplayName(item)
    const qualifier = cateringZeroPriceQualifier(item)
    const nameText = qualifier ? `${name} (${qualifier})` : name
    const qty = toNum(item.quantity)
    const unitPrice = toNum(item.unit_price)
    const lineTotal = round2(itemLineTotal(item))
    const base = qty !== null && unitPrice !== null ? round2(qty * unitPrice) : 0
    const subLine = buildSubLine([discountPhrase(item, base, lineTotal), item.notes ?? null])
    let height = ROW_PADDING_MM + linesFor(nameText, NAME_CHARS_PER_LINE) * NAME_LINE_MM
    if (subLine) {
      height += SUB_MARGIN_MM + linesFor(plainText(subLine), SUB_CHARS_PER_LINE) * SUB_LINE_MM
    }
    return Math.max(MIN_ROW_MM, height)
  }
  const entryHeightMm = (entry: ScheduleEntry): number =>
    entry.kind === 'group' ? GROUP_HEADING_MM : rowHeightMm(entry.item)

  const calloutHeightMm = (html: string): number =>
    CALLOUT_FIXED_MM + linesFor(plainText(html), CALLOUT_CHARS_PER_LINE) * CALLOUT_LINE_MM
  const tieOutRows = hasBookingDiscount ? 5 : 3
  const finalFurnitureMm =
    SECTION_LABEL_MM + // "Totals" label
    tieOutRows * FIN_ROW_MM +
    (discountReasonHtml ? linesFor(discountReason, 90) * SUB_LINE_MM + SUB_MARGIN_MM : 0) +
    TABLE_MARGIN_MM +
    scheduleFootnotesHtml.callouts.reduce((sum, html) => sum + calloutHeightMm(html), 0)
  // Every sheet carries the page label, the column header row and the table margin.
  const rowBudgetMm = USABLE_HEIGHT_MM - SECTION_LABEL_MM - COLUMN_HEADER_MM - TABLE_MARGIN_MM
  const finalRowBudgetMm = rowBudgetMm - finalFurnitureMm

  const heightOf = (entries: ScheduleEntry[]): number =>
    entries.reduce((sum, entry) => sum + entryHeightMm(entry), 0)
  const continuedHeading = (index: number): ScheduleEntry | null => {
    // Repeat the group heading, marked as continued, when a group spans sheets.
    if (scheduleEntries[index]?.kind !== 'row') return null
    const lastGroup = scheduleEntries
      .slice(0, index)
      .reverse()
      .find((e): e is { kind: 'group'; label: string } => e.kind === 'group')
    return lastGroup ? { kind: 'group', label: `${lastGroup.label} (continued)` } : null
  }

  const chunks: ScheduleEntry[][] = []
  let cursor = 0
  while (cursor < scheduleEntries.length) {
    const lead = continuedHeading(cursor)
    const remaining = scheduleEntries.slice(cursor)
    const withLead = lead ? [lead, ...remaining] : remaining
    // Everything left fits with the totals beneath it: this is the last sheet.
    if (heightOf(withLead) <= finalRowBudgetMm) {
      chunks.push(withLead)
      break
    }
    // Otherwise fill this sheet, never ending it on a group heading and always
    // leaving at least one row for the sheet that carries the totals.
    const chunk: ScheduleEntry[] = lead ? [lead] : []
    let used = lead ? entryHeightMm(lead) : 0
    let next = cursor
    while (next < scheduleEntries.length) {
      const entry = scheduleEntries[next]
      const cost = entryHeightMm(entry)
      if (chunk.some((e) => e.kind === 'row') && used + cost > rowBudgetMm) break
      chunk.push(entry)
      used += cost
      next += 1
    }
    while (chunk.length > 0 && chunk[chunk.length - 1].kind === 'group') {
      chunk.pop()
      next -= 1
    }
    if (next >= scheduleEntries.length) {
      // Everything left would fit on this sheet, but not with the totals beneath it,
      // so it goes over two sheets. Share the rows out evenly rather than leaving one
      // line alone above the totals (the 10 November 2026 report): move rows to the
      // final sheet until it holds about half, as long as they still fit there.
      const half = heightOf(withLead) / 2
      let moved = 0
      // Never move the sheet's last row: a sheet always keeps at least one.
      while (chunk.filter((e) => e.kind === 'row').length > 1) {
        const entry = chunk.pop() as ScheduleEntry
        next -= 1
        moved += entryHeightMm(entry)
        while (chunk.length > 0 && chunk[chunk.length - 1].kind === 'group') {
          moved += entryHeightMm(chunk.pop() as ScheduleEntry)
          next -= 1
        }
        // The next row that would move, plus room for a "(continued)" heading.
        const candidate = chunk[chunk.length - 1]
        const nextCost = candidate ? entryHeightMm(candidate) : Infinity
        if (moved >= half || moved + nextCost + GROUP_HEADING_MM > finalRowBudgetMm) break
      }
    }
    if (next >= scheduleEntries.length) {
      // Nothing could move to a sheet of its own: the totals alone are taller than the
      // room left after a single row (only possible with an extreme discount reason or
      // note). Print them on this sheet; if it overflows, the PDF render refuses the
      // clipped sheet with an error rather than this loop running for ever.
      chunks.push(withLead)
      break
    }
    chunks.push(chunk)
    cursor = next
  }

  // The tie-out is built from `money` and from figures already printed above it.
  // The label on the final row is verbatim page 1's, so the reader can match the
  // two pages by eye. "VAT" is deliberately not "VAT at 20%": on a discounted
  // booking the VAT is round2(vatRaw * factor) and can differ from 20% of the
  // printed net by a penny, which would be false on the face of the page.
  const tieOutHtml = `
            <p class="section-label gap">Totals</p>
            <div class="fin">
              <div class="fin-row"><span class="fk">Sum of items listed above (excl. VAT)</span><span class="fv">${formatCurrency(printedSubtotal)}</span></div>
              ${hasBookingDiscount ? `<div class="fin-row"><span class="fk">Less discount applied to the booking as a whole (excl. VAT)${discountReasonHtml ? `<span class="fin-sub">Reason: ${discountReasonHtml}</span>` : ''}</span><span class="fv">&minus;${formatCurrency(bookingDiscount)}</span></div>
              <div class="fin-row"><span class="fk">Event price before VAT</span><span class="fv">${formatCurrency(money.discountedNet)}</span></div>` : ''}
              <div class="fin-row"><span class="fk">VAT</span><span class="fv">${formatCurrency(money.vatAmount)}</span></div>
              <div class="fin-row total"><span class="fk">Event price, excluding deposit</span><span class="fv">${formatCurrency(eventPriceGross)}</span></div>
            </div>`

  // A booking-level discount is spread pro-rata across the lines and belongs to
  // none of them, so it has to be explained in words or the table looks wrong.
  // The deposit must appear nowhere as a figure on this page, or the customer
  // will read the schedule total as everything owed. It is named in words only.
  function buildScheduleFootnotes(): { html: string; callouts: string[] } {
    const reasonClause = discountReasonHtml ? ` The reason given for it: ${discountReasonHtml}.` : ''
    let bookingDiscountSentence = ''
    if (hasBookingDiscount) {
      if (booking.discount_type === 'percent') {
        const pct = String(round2(Number(booking.discount_amount ?? 0)))
        bookingDiscountSentence = ` A discount of ${pct}% has been agreed on the booking as a whole. It applies to the total before VAT, not to any single item above, and the VAT shown is charged on the reduced amount.${reasonClause}`
      } else if (money.discountedNet <= 0) {
        bookingDiscountSentence = ` A discount has been agreed on the booking as a whole. It reduces the total before VAT to nil; nothing further is carried forward.${reasonClause}`
      } else {
        bookingDiscountSentence = ` A fixed discount of ${formatCurrency(bookingDiscount)} has been agreed on the booking as a whole. It is not attached to any single item above: it reduces the total before VAT, and the VAT shown is charged on the reduced amount.${reasonClause}`
      }
    }
    const first = `All values in the table above exclude VAT. The VAT shown is the VAT included in the event price on page 1, and the event price, excluding deposit, is the same figure as the financial summary on page 1.${bookingDiscountSentence}`
    const second = depositApplied
      ? `This schedule covers the event price. The deposit of ${formatCurrency(appliedDepositAmount)} has been applied towards that price and is not an additional charge.`
      : depositRequired
      ? `This schedule covers the event price only. The booking and damage deposit of ${formatCurrency(depositAmount)} is not part of the event price and is not included in the figures above. It is shown separately on page 1, where it is added to give the total to pay before the event.`
      : 'This schedule covers the event price only. No booking and damage deposit is payable for this event.'
    return {
      callouts: [first, second],
      html: `
            <p class="callout">${first}</p>
            <p class="callout" style="margin-bottom:0;">${second}</p>`,
    }
  }

  const scheduleSheetsHtml =
    orderedItems.length === 0
      ? ''
      : chunks
          .map((chunk, index) => {
            const isLast = index === chunks.length - 1
            const body = chunk
              .map((entry) =>
                entry.kind === 'group'
                  ? `
              <div class="sched-group">${escapeHtml(entry.label)}</div>`
                  : scheduleRowHtml(entry.item),
              )
              .join('')
            return `
    <!-- ===== CONTRACT SCHEDULE SHEET ===== -->
    <section class="sheet" data-doc="contract">
      <div class="sheet-inner">
        ${runHead('Private booking contract', `Ref <b>${ref}</b>`)}
        <div class="body sched-body">
          <p class="section-label">Schedule of booked items${chunks.length > 1 ? ` (${index + 1} of ${chunks.length})` : ''}</p>
          <div class="sched-wrap">
            <div class="sched">
              <div class="sched-h">Item</div>
              <div class="sched-h num">Qty</div>
              <div class="sched-h num">Unit &pound;</div>
              <div class="sched-h num">Line &pound;</div>${body}
            </div>
          </div>
          <div class="sched-tail">${isLast ? `${tieOutHtml}
${scheduleFootnotesHtml.html}` : ''}</div>
        </div>
        ${runFoot(regShort, 'Page')}
      </div>
    </section>`
          })
          .join('\n')

  // Colours come from STAFF. The screen-only stage around the sheets is dark and STAFF has no
  // on-dark set, so the stage uses STAFF.text as its backdrop and the light neutrals for its copy.
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Anchor — Private Booking Contract — ${safeCustomerName}</title>

<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=Outfit:wght@300;400;500;600;700;800&family=Clicker+Script&display=swap" rel="stylesheet">

<style>
  :root{
    --paper:${STAFF.surface};
    --ink:${STAFF.textStrong};
    --ink-soft:${STAFF.text};
    --ink-mute:${STAFF.textMuted};
    --rule:${STAFF.borderStrong};
    --font-display:'DM Serif Display', Georgia, serif;
    --font-body:'Outfit', system-ui, -apple-system, sans-serif;
    --font-script:'Clicker Script', cursive;
  }

  *{ box-sizing:border-box; }
  html,body{ margin:0; padding:0; }
  body{
    background:${STAFF.text};
    font-family:var(--font-body);
    color:var(--ink);
    -webkit-print-color-adjust:exact; print-color-adjust:exact;
  }

  /* ---------- screen scaffolding ---------- */
  .screen-note{ color:${STAFF.border}; font-size:13.5px; text-align:center; padding:24px 16px 4px; line-height:1.6; }
  .screen-note strong{ color:${STAFF.surface}; font-weight:600; }
  .screen-note .sub{ display:block; color:${STAFF.textSubtle}; font-size:12px; margin-top:5px; }
  .toolbar{ display:flex; align-items:center; justify-content:center; gap:14px; padding:6px 0 2px; }
  .print-btn{ font-family:var(--font-body); font-weight:600; font-size:13px; color:${STAFF.primaryFg}; background:${STAFF.primary}; border:0; border-radius:999px; padding:9px 22px; cursor:pointer; }
  .print-btn:hover{ background:${STAFF.primaryHover}; }
  .back-link{ font-family:var(--font-body); font-weight:600; font-size:13px; color:${STAFF.border}; text-decoration:none; border:1px solid ${STAFF.textMuted}; border-radius:999px; padding:8px 18px; }
  .back-link:hover{ color:${STAFF.surface}; border-color:${STAFF.border}; }
  .stage{ display:flex; flex-direction:column; align-items:center; gap:10mm; padding:22px 0 70px; }

  .doc-divider{ width:210mm; max-width:92vw; color:${STAFF.border}; text-align:center; font-size:12px; letter-spacing:.18em; text-transform:uppercase; display:flex; align-items:center; gap:14px; opacity:.75; }
  .doc-divider::before,.doc-divider::after{ content:""; flex:1; height:1px; background:${STAFF.textMuted}; }

  /* ---------- A4 sheet ---------- */
  .sheet{ width:210mm; height:297mm; background:var(--paper); padding:11mm 12mm; position:relative; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 16px 46px rgba(0,0,0,.42); }
  .sheet::after{ content:""; position:absolute; inset:5.5mm; border:1px solid var(--ink); pointer-events:none; z-index:1; }
  .sheet-inner{ position:relative; z-index:2; display:flex; flex-direction:column; height:100%; }

  /* ---------- running header ---------- */
  .run-head{ display:flex; align-items:flex-end; justify-content:space-between; gap:8mm; padding-bottom:2.4mm; border-bottom:1px solid var(--ink); }
  .run-head-logo{ height:8mm; width:auto; display:block; }
  .run-head-meta{ text-align:right; line-height:1.3; }
  .doc-kind{ display:block; font-family:var(--font-display); font-size:14px; color:var(--ink); line-height:1; letter-spacing:-.01em; }
  .doc-ref{ display:block; font-size:8px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-mute); margin-top:1.2mm; }
  .doc-ref b{ color:var(--ink-soft); font-weight:600; }

  /* ---------- body ---------- */
  .body{ flex:1 1 auto; padding-top:3.4mm; min-height:0; }

  /* ---------- cover ---------- */
  .cover-kicker{ font-weight:600; font-size:8.5px; letter-spacing:.22em; text-transform:uppercase; color:var(--ink-mute); margin:0 0 2mm; }
  .cover-title{ font-family:var(--font-display); font-weight:400; font-size:34px; line-height:1.02; color:var(--ink); letter-spacing:-.02em; margin:0 0 2mm; }
  .cover-script{ font-family:var(--font-script); font-size:19px; color:var(--ink-soft); line-height:1; margin:0 0 4mm; }
  .meta{ display:grid; grid-template-columns:repeat(3,1fr); border:1px solid var(--ink); margin:0 0 4mm; }
  .meta-cell{ padding:2.8mm 4mm; border-right:1px solid var(--rule); }
  .meta-cell:last-child{ border-right:0; }
  .meta-label{ font-weight:600; font-size:8px; letter-spacing:.14em; text-transform:uppercase; color:var(--ink-mute); margin:0 0 1.4mm; }
  .meta-value{ font-size:12.5px; font-weight:500; color:var(--ink); margin:0; line-height:1.25; }

  .section-label{ font-weight:700; font-size:9.5px; letter-spacing:.2em; text-transform:uppercase; color:var(--ink); margin:0 0 2.4mm; padding-bottom:1.4mm; border-bottom:1px solid var(--rule); }
  .section-label.gap{ margin-top:4mm; }

  /* detail rows (customer / event) */
  .detail-grid{ display:grid; grid-template-columns:1fr 1fr; gap:1.6mm 8mm; margin:0 0 4mm; }
  .drow{ display:flex; gap:3mm; font-size:11.5px; line-height:1.4; align-items:baseline; }
  .drow .dk{ font-size:8px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-mute); font-weight:600; min-width:24mm; flex-shrink:0; }
  .drow .dv{ color:var(--ink); font-weight:500; }

  /* financial summary + deposit side by side */
  .money{ display:grid; grid-template-columns:1fr 1fr; gap:6mm; margin:0 0 4mm; align-items:start; }
  .fin{ border:1px solid var(--ink); }
  .fin-row{ display:flex; justify-content:space-between; align-items:baseline; padding:1.4mm 3.6mm; border-bottom:1px solid var(--rule); font-size:11px; color:var(--ink-soft); }
  .fin-row:last-child{ border-bottom:0; }
  .fin-row .fv{ font-weight:600; color:var(--ink); font-variant-numeric:tabular-nums; }
  .fin-row.total{ background:${STAFF.surfaceHover}; }
  .fin-row.total .fk{ font-weight:700; color:var(--ink); text-transform:uppercase; letter-spacing:.06em; font-size:9.5px; }
  .fin-row.total .fv{ font-size:13px; }
  .deposit-box{ border:1.4px solid var(--ink); padding:3mm 4mm; background:${STAFF.surfaceHover}; display:flex; flex-direction:column; justify-content:center; height:100%; }
  .deposit-box .db-l{ font-weight:700; font-size:10px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink); }
  .deposit-box .db-r{ font-family:var(--font-display); font-size:26px; color:var(--ink); line-height:1; margin:1.4mm 0; }
  .deposit-box small{ font-weight:500; font-size:9px; color:var(--ink-mute); line-height:1.35; }
  .callout{ font-size:10px; line-height:1.45; color:var(--ink-soft); border-left:2px solid var(--ink); padding:0.6mm 0 0.6mm 3.6mm; margin:0 0 4mm; }
  .callout b{ color:var(--ink); font-weight:700; }

  /* ---------- schedule of booked items ----------
     .sheet is fixed-height with overflow:hidden and .run-foot pins to the bottom,
     so overflowing content paints over the legal footer from the first millimetre.
     Giving the table the flexible slot means item rows clip before the totals do:
     a visibly missing row rather than an invisible legal defect.
     All padding is in mm, and every line-height is declared, so the reader's
     browser minimum-font-size setting cannot reflow this block. */
  .sched-body{ display:flex; flex-direction:column; }
  .sched-wrap{ flex:1 1 auto; min-height:0; overflow:hidden; }
  .sched-tail{ flex:0 0 auto; }
  .sched{ display:grid; grid-template-columns:1fr 20mm 20mm 20mm; border:1px solid var(--ink); margin:0 0 4mm; }
  .sched-h{ font-weight:700; font-size:9px; line-height:1.25; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-mute); padding:2.2mm 3.6mm; border-bottom:1px solid var(--ink); }
  .sched-c{ font-size:11px; line-height:1.35; color:var(--ink-soft); padding:2.2mm 3.6mm; border-bottom:1px solid var(--rule); overflow-wrap:anywhere; }
  .sched-h.num, .sched-c.num{ text-align:right; font-variant-numeric:tabular-nums; }
  .sched-c.num{ font-weight:600; color:var(--ink); }
  .fin-sub{ display:block; font-size:9px; line-height:1.35; color:var(--ink-mute); margin-top:0.6mm; }
  .sched-sub{ display:block; font-size:9px; line-height:1.35; color:var(--ink-mute); margin-top:0.6mm; }
  .sched-group{ grid-column:1 / -1; font-weight:700; font-size:9px; line-height:1.25; letter-spacing:.14em; text-transform:uppercase; color:var(--ink); padding:2mm 3.6mm 1.4mm; border-bottom:1px solid var(--rule); background:${STAFF.surfaceHover}; }

  /* ---------- numbered clauses (waiver) ---------- */
  ol.contract{ list-style:none; margin:0; padding:0; counter-reset:l1; }
  ol.contract > li{ counter-increment:l1; margin:0 0 1.7mm; break-inside:avoid; }
  ol.contract > li:last-child{ margin-bottom:0; }
  .clause-h{ position:relative; padding-left:6.5mm; font-weight:700; font-size:10.5px; color:var(--ink); margin:0 0 0.8mm; line-height:1.2; }
  .clause-h::before{ content:counter(l1) "."; position:absolute; left:0; top:0; width:6mm; font-weight:700; }
  ol.sub{ list-style:none; margin:0; padding:0; counter-reset:l2; }
  ol.sub > li{ counter-increment:l2; position:relative; padding-left:8.5mm; font-size:9px; line-height:1.3; color:var(--ink-soft); margin:0 0 0.6mm; }
  ol.sub > li::before{ content:counter(l1) "." counter(l2); position:absolute; left:0; top:0; font-weight:600; color:var(--ink); font-size:9px; }
  ol.sub > li:last-child{ margin-bottom:0; }
  ol.sub b{ color:var(--ink); font-weight:600; }

  /* ---------- prose (deposit info, agreement) ---------- */
  .tc > p{ font-size:10.1px; line-height:1.4; color:var(--ink-soft); margin:0 0 1.4mm; }
  .tc > p:last-child{ margin-bottom:0; }
  .tc b{ color:var(--ink); font-weight:600; }

  /* ---------- two-column terms ---------- */
  .tc-cols{ columns:2; column-gap:7mm; }
  .tc-sec{ break-inside:avoid; margin:0 0 2.1mm; }
  .tc-h{ font-weight:700; font-size:9px; letter-spacing:.1em; text-transform:uppercase; color:var(--ink); margin:0 0 0.9mm; padding-bottom:0.8mm; border-bottom:1px solid var(--rule); }
  .tc-sec p{ font-size:8.8px; line-height:1.3; color:var(--ink-soft); margin:0 0 0.9mm; }
  .tc-sec p:last-child{ margin-bottom:0; }
  .tc-sec b{ color:var(--ink); font-weight:600; }

  /* bullet points */
  ul.points{ list-style:none; margin:0; padding:0; columns:2; column-gap:7mm; }
  ul.points > li{ position:relative; padding-left:4.6mm; font-size:10px; line-height:1.34; color:var(--ink-soft); margin:0 0 1.2mm; break-inside:avoid; }
  ul.points > li::before{ content:""; position:absolute; left:0; top:1.8mm; width:2.2mm; border-top:1px solid var(--ink); }
  ul.points > li b{ color:var(--ink); font-weight:600; }

  .addr{ font-size:9.4px; line-height:1.4; color:var(--ink); font-weight:500; border-left:2px solid var(--ink); padding-left:4mm; margin:2mm 0 0; }

  /* ---------- signatures ---------- */
  .sign-intro{ font-size:10.4px; line-height:1.5; color:var(--ink-soft); margin:0 0 3.4mm; }
  .sign-intro b{ color:var(--ink); font-weight:600; }
  .sign-grid{ display:grid; grid-template-columns:1fr 1fr; gap:7mm; }
  .sign-card{ border:1px solid var(--ink); padding:4mm 4.4mm; }
  .sign-card-h{ font-weight:700; font-size:9.5px; letter-spacing:.1em; text-transform:uppercase; color:var(--ink); margin:0 0 0.8mm; line-height:1.35; }
  .sign-card-sub{ font-size:10px; color:var(--ink-mute); line-height:1.4; margin:0 0 5mm; }
  .sf{ margin:0 0 4.6mm; }
  .sf:last-child{ margin-bottom:0; }
  .sf-rule{ border-bottom:1px solid var(--ink); height:7mm; position:relative; }
  .sf-rule.tall{ height:11mm; }
  .sf-v{ position:absolute; left:1mm; bottom:1.2mm; font-size:12px; color:var(--ink); font-weight:500; }
  .sf-cap{ font-size:8.5px; letter-spacing:.1em; text-transform:uppercase; color:var(--ink-mute); margin:1mm 0 0; display:block; }
  .sf-row{ display:grid; grid-template-columns:1fr 1fr; gap:4.4mm; }

  .fill{ color:var(--ink-mute); border-bottom:1px dotted var(--ink-mute); padding:0 2px; font-style:normal; }

  /* ---------- running footer ---------- */
  .run-foot{ margin-top:auto; padding-top:2.4mm; border-top:1px solid var(--ink); display:flex; align-items:center; justify-content:space-between; gap:6mm; }
  .foot-reg{ font-size:8px; line-height:1.4; color:var(--ink-mute); max-width:120mm; }
  .foot-reg b{ color:var(--ink-soft); font-weight:600; }
  .foot-right{ display:flex; align-items:center; gap:6mm; flex-shrink:0; }
  .foot-init{ font-size:8px; letter-spacing:.06em; text-transform:uppercase; color:var(--ink-mute); display:flex; align-items:center; gap:2.2mm; white-space:nowrap; }
  .init-box{ display:inline-block; width:11mm; height:5.4mm; border:1px solid var(--ink); vertical-align:middle; }
  .foot-page{ font-size:8.5px; letter-spacing:.06em; color:var(--ink-soft); white-space:nowrap; }
  .foot-page b{ color:var(--ink); font-weight:600; }

  @media print{
    @page{ size:A4 portrait; margin:0; }
    body{ background:${STAFF.surface}; }
    .screen-note,.toolbar,.doc-divider{ display:none !important; }
    .stage{ display:block; padding:0; gap:0; }
    .sheet{ box-shadow:none; break-after:page; }
    .sheet:last-child{ break-after:auto; }
  }
</style>
</head>
<body>

  <div class="screen-note">
    <strong>The Anchor — Private booking contract.</strong> ${safeCustomerName} &middot; ${safeEventType} &middot; ${eventDate} &middot; ref ${ref}.${hasOwnFood ? ' Followed by an <strong>optional self-catering and outside food responsibility agreement</strong> (separate annex, separate signature).' : ''}
    <span class="sub">Use <strong>Download PDF</strong> for the exact layout. The browser Print button follows your own print settings (e.g. a minimum font size), which can shift the layout.</span>
  </div>
  <div class="toolbar">
    <a class="back-link" href="/private-bookings/${booking.id}">&larr; Back to booking</a>
    <a class="print-btn" href="/api/private-bookings/contract?bookingId=${booking.id}&amp;format=pdf">Download PDF</a>
    <button class="back-link" type="button" style="cursor:pointer; background:transparent;" onclick="window.print()">Print</button>
  </div>

  <div class="stage">

    <!-- ===== CONTRACT PAGE 1 — cover, details, financial & inclusions ===== -->
    <section class="sheet" data-doc="contract">
      <div class="sheet-inner">
        ${runHead('Private booking contract', `Ref <b>${ref}</b>`)}
        <div class="body">
          <p class="cover-kicker">This agreement</p>
          <h1 class="cover-title">Private booking contract</h1>
          <p class="cover-script">Your event, secured with us</p>

          <div class="meta">
            <div class="meta-cell"><p class="meta-label">Date generated</p><p class="meta-value">${generatedDate}</p></div>
            <div class="meta-cell"><p class="meta-label">Event date</p><p class="meta-value">${eventDateTime}</p></div>
            <div class="meta-cell"><p class="meta-label">Event type</p><p class="meta-value">${safeEventType}</p></div>
          </div>

          <p class="section-label">Customer &amp; event details</p>
          <div class="detail-grid">
            <div class="drow"><span class="dk">Name</span><span class="dv">${safeCustomerName}</span></div>
            <div class="drow"><span class="dk">Phone</span><span class="dv">${safePhone}</span></div>
            <div class="drow"><span class="dk">Email</span><span class="dv">${safeEmail}</span></div>
            <div class="drow"><span class="dk">Expected guests</span><span class="dv">${guestCount}</span></div>
            <div class="drow"><span class="dk">Setup access from</span><span class="dv">${setupAccess}</span></div>
            <div class="drow"><span class="dk">Clear-down by</span><span class="dv">${cleardownAccess}</span></div>
            <div class="drow" style="grid-column:1 / -1;"><span class="dk">Venue</span><span class="dv">${venue}</span></div>
            ${safeSpecialRequirements ? `<div class="drow" style="grid-column:1 / -1;"><span class="dk">Special requirements</span><span class="dv">${safeSpecialRequirements}</span></div>` : ''}
            ${safeAccessibilityNeeds ? `<div class="drow" style="grid-column:1 / -1;"><span class="dk">Accessibility</span><span class="dv">${safeAccessibilityNeeds}</span></div>` : ''}
            ${safeContractNote ? `<div class="drow" style="grid-column:1 / -1;"><span class="dk">Note</span><span class="dv">${safeContractNote}</span></div>` : ''}
          </div>

          <p class="section-label">Financial summary</p>
          <div class="money">
            <div class="fin">
              <div class="fin-row"><span class="fk">Original event price before discounts (excl. VAT)</span><span class="fv">${formatCurrency(originalNet)}</span></div>
              <div class="fin-row"><span class="fk">Discounts (excl. VAT)</span><span class="fv">${discountTotal > 0 ? `&minus;${formatCurrency(discountTotal)}` : formatCurrency(0)}</span></div>
              <div class="fin-row"><span class="fk">Event price, excluding deposit</span><span class="fv">${formatCurrency(eventPriceGross)}</span></div>
              <div class="fin-row"><span class="fk">VAT included in event price</span><span class="fv">${formatCurrency(money.vatAmount)}</span></div>
              <div class="fin-row"><span class="fk">${depositApplied ? 'Deposit applied to invoice' : 'Booking and damage deposit (held separately)'}</span><span class="fv">${depositRequired ? formatCurrency(depositApplied ? appliedDepositAmount : depositAmount) : 'None'}</span></div>
              <div class="fin-row total"><span class="fk">Total to pay before the event</span><span class="fv">${formatCurrency(totalToPay)}</span></div>
              <div class="fin-row"><span class="fk">Event payments received</span><span class="fv">${formatCurrency(eventPaidAmount)}</span></div>
              <div class="fin-row"><span class="fk">Event balance outstanding</span><span class="fv">${formatCurrency(eventOutstanding)}</span></div>
              <div class="fin-row"><span class="fk">Amount potentially returnable after the event</span><span class="fv">${formatCurrency(separateDepositAmount)}</span></div>
            </div>
            ${depositBoxHtml}
          </div>
          ${depositCalloutHtml}

          <p class="section-label">What&rsquo;s included &mdash; and what&rsquo;s not</p>
          <p style="font-size:10px; line-height:1.44; color:var(--ink-soft); margin:0 0 1.6mm;">Only the items, services, spaces, packages and vendors listed in this booking are included. Unless the booking says otherwise, standard venue hire includes tables and chairs, basic room layout, bar service, the setup and clear-down access shown in your booking details above (one hour either side of the booking unless we have agreed otherwise in writing), use of toilets, use of the booked area, normal cleaning after ordinary use, and the General Manager or duty manager as your event contact.</p>
          <p style="font-size:10px; line-height:1.44; color:var(--ink-soft); margin:0 0 2.4mm;">The following are not included unless explicitly itemised:</p>
          <ul class="points">
            <li>Waiting staff or table service</li>
            <li>Linen, decorations and centrepieces</li>
            <li>Catering</li>
            <li>DJ, band or other entertainment</li>
            <li>Projector, screen or microphone</li>
            <li>Photography or videography</li>
            <li>Security</li>
            <li>Private bar or exclusive venue hire</li>
            <li>Extra setup or clear-down time</li>
            <li>Removal of rubbish from outside food, decorations or supplier items</li>
          </ul>
          <p class="callout" style="margin-top:2.4mm; margin-bottom:0;">All drinks must be purchased from The Anchor. External drinks are not permitted. If a service you need is not listed, please talk to us before the event so we can arrange it.</p>
        </div>
        ${runFoot(regFull, 'Page')}
      </div>
    </section>

${scheduleSheetsHtml}

    <!-- ===== CONTRACT PAGE: deposit info, agreement & signatures ===== -->
    <section class="sheet" data-doc="contract">
      <div class="sheet-inner">
        ${runHead('Private booking contract', `Ref <b>${ref}</b>`)}
        <div class="body">
          <p class="section-label">Deposit information</p>
          <div class="tc">
${depositRequired ? `            <p>A booking and damage deposit is required to secure the date and time shown in this contract. The deposit secures the booking, removes the date and time from general availability, and protects The Anchor against reasonable cancellation losses, damage, missing items, specialist cleaning, unauthorised overtime, unpaid charges, supplier costs, special-order items and other sums arising from the event.</p>
            <p>The booking is not confirmed until the deposit has been received in cleared funds and The Anchor has issued written confirmation. Before payment, The Anchor may place a provisional hold on the date and time. A provisional hold is not a confirmed booking and may be released if the deposit is not received in cleared funds by the hold expiry date, unless The Anchor agrees otherwise in writing.</p>
            ${depositApplied ? '<p>The recorded arrangement for this booking applies the deposit towards the invoice. It is not held as a separate refundable bond. Any refund requires review against the invoice.</p>' : '<p>The deposit is separate from and additional to the event price. It cannot be used as payment towards the event balance, bar spend, catering, entertainment, venue hire, supplier charges or any other event cost.</p>'}
            ${depositApplied ? '' : '<p>If the event proceeds as booked, The Anchor will process the deposit refund within <b>48 hours</b> after the event, provided the full balance has been paid, all agreed charges have been settled, and no deductions are required. The Anchor may use this 48-hour period to inspect the premises and complete cleaning checks.</p>'}
            <p>Any proposed deduction will be documented and discussed with the Host before it is made. Ordinary incidental wear and minor glass breakages are not charged. Where sums owed exceed the deposit, the Host must pay the balance on demand.</p>` : `            <p>No booking deposit is required for this event. The booking is confirmed once agreed in writing with The Anchor.</p>
            <p>The Host remains responsible for reasonable costs arising from the event, including damage, missing items, specialist cleaning, unauthorised overtime, unpaid charges, supplier costs and special-order items, which are payable on demand. Ordinary incidental wear and minor glass breakages are not charged. Any proposed charge will be documented and discussed with the Host before it is made.</p>`}
          </div>

          <p class="section-label gap">Agreement</p>
          <div class="tc">
${depositRequired ? `            <p>I, <b>${safeCustomerName}</b>, agree to engage ${company.name} to host my event described as <b>&ldquo;${safeEventType}&rdquo;</b> on <b>${eventDate}</b> from <b>${startTime}</b> to <b>${endTime}</b> at ${venue}.</p>
            ${depositApplied
              ? `<p>I agree to pay the event price of <b>${formatCurrency(eventPriceGross)}</b> (including VAT). The deposit of <b>${formatCurrency(appliedDepositAmount)}</b> has been applied towards the invoice under the recorded arrangement for this booking.</p>`
              : `<p>I agree to pay the event price of <b>${formatCurrency(eventPriceGross)}</b> (including VAT) and the separate booking and damage deposit of <b>${formatCurrency(depositAmount)}</b>. I understand that the deposit is separate from and additional to the event price and cannot be used towards the event balance or any other charge.</p>`}
            <p>The full event balance, final guest numbers, catering choices, supplier details, entertainment details, decoration plans, running order, allergy information, dietary requirements and accessibility requirements are due no later than <b>${balanceDueDate}</b>, unless The Anchor has agreed a different written deadline.</p>
            <p>If I provide final details late, I understand The Anchor will try to help where reasonably possible, but preferred menus, suppliers, layouts, timings, equipment or other options may no longer be available. If essential details or payment remain outstanding after reminder and General Manager review, The Anchor may treat the booking as cancelled by me.</p>
            <p>By signing below, paying the deposit, or otherwise confirming the booking in writing after receiving this Agreement, I confirm that I have read, understood and agree to be bound by this Agreement and its terms and conditions.</p>` : `            <p>I, <b>${safeCustomerName}</b>, agree to engage ${company.name} to host my event described as <b>&ldquo;${safeEventType}&rdquo;</b> on <b>${eventDate}</b> from <b>${startTime}</b> to <b>${endTime}</b> at ${venue}.</p>
            <p>I agree to pay the event price of <b>${formatCurrency(eventPriceGross)}</b> (including VAT). No booking and damage deposit is required for this event.</p>
            <p>The full event balance, final guest numbers, catering choices, supplier details, entertainment details, decoration plans, running order, allergy information, dietary requirements and accessibility requirements are due no later than <b>${balanceDueDate}</b>, unless The Anchor has agreed a different written deadline.</p>
            <p>If I provide final details late, I understand The Anchor will try to help where reasonably possible, but preferred menus, suppliers, layouts, timings, equipment or other options may no longer be available. If essential details or payment remain outstanding after reminder and General Manager review, The Anchor may treat the booking as cancelled by me.</p>
            <p>By signing below or otherwise confirming the booking in writing after receiving this Agreement, I confirm that I have read, understood and agree to be bound by this Agreement and its terms and conditions.</p>`}
          </div>

          <div class="sign-grid" style="margin-top:5mm;">
            <div class="sign-card">
              <p class="sign-card-h">Signed by the Host</p>
              <p class="sign-card-sub">The person booking and accepting responsibility for the event</p>
              ${signingSlots ? signatureSlot(CONTRACT_SLOT_HOST) : `<div class="sf"><div class="sf-rule"></div><span class="sf-cap">Host name</span></div>
              <div class="sf-row">
                <div class="sf" style="margin-bottom:0;"><div class="sf-rule tall"></div><span class="sf-cap">Signature</span></div>
                <div class="sf" style="margin-bottom:0;"><div class="sf-rule tall"></div><span class="sf-cap">Date</span></div>
              </div>`}
            </div>
            <div class="sign-card">
              <p class="sign-card-h">For The Anchor</p>
              <p class="sign-card-sub">For and on behalf of ${company.name}</p>
              ${signingSlots ? signatureSlot(CONTRACT_SLOT_ANCHOR) : `<div class="sf"><div class="sf-rule"></div><span class="sf-cap">Name &amp; position</span></div>
              <div class="sf-row">
                <div class="sf" style="margin-bottom:0;"><div class="sf-rule tall"></div><span class="sf-cap">Signature</span></div>
                <div class="sf" style="margin-bottom:0;"><div class="sf-rule tall"></div><span class="sf-cap">Date</span></div>
              </div>`}
            </div>
          </div>
        </div>
        ${runFoot(regShort, 'Page')}
      </div>
    </section>

    <!-- ===== CONTRACT PAGE: terms (1 of 2) ===== -->
    <section class="sheet" data-doc="contract">
      <div class="sheet-inner">
        ${runHead('Private booking contract', `Ref <b>${ref}</b>`)}
        <div class="body">
          <p class="section-label">Terms &amp; conditions</p>
          <div class="tc-cols">
            <div class="tc-sec">
              <p class="tc-h">The parties and definitions</p>
              <p>In this Agreement, &ldquo;The Anchor&rdquo;, &ldquo;we&rdquo;, &ldquo;us&rdquo; and &ldquo;our&rdquo; mean <b>${company.name}</b>, company registration number ${company.registrationNumber}, VAT number ${company.vatNumber}, of ${company.address}. &ldquo;Host&rdquo; means the person booking and accepting responsibility for the event. &ldquo;Agreement&rdquo; means the booking agreement, these terms, and any signed annex or approved booking schedule. &ldquo;Event&rdquo; means the private booking described in the booking schedule.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Reservation and deposit</p>
              <p>A booking and damage deposit is required to secure the date and time shown in the booking schedule, unless the financial summary states that no deposit is payable. Before payment, The Anchor may place a provisional hold on the date and time. A provisional hold is not a confirmed booking and may be released if the deposit is not received in cleared funds by the hold expiry date, unless The Anchor agrees otherwise in writing. The booking is confirmed only when the deposit has been received in cleared funds and The Anchor has issued written confirmation.</p>
              ${depositApplied ? '<p>The recorded arrangement for this booking applies the deposit towards the invoice. It is not held as a separate refundable bond. Any refund requires review against the invoice.</p>' : '<p>The deposit is separate from and additional to the event price and cannot be used towards the event balance, bar spend, catering, entertainment, venue hire, supplier charges or any other event cost. If the event proceeds as booked, the deposit refund is processed within 48 hours after the event, provided the full balance has been paid, all agreed charges have been settled and no deductions are required. The Anchor may use this 48-hour period to inspect the premises and complete cleaning checks.</p>'}
              <p>Any proposed deduction will be documented and discussed with the Host before it is made. Ordinary incidental wear and minor glass breakages are not charged. Where sums owed exceed the deposit, the Host must pay the balance on demand.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Cancellation</p>
              <p>The Host may cancel only by written notice, sent by email to ${company.email} or by WhatsApp or text message to a number used by The Anchor for the booking. A telephone call alone does not cancel the booking. The cancellation date is the date and time The Anchor receives the written cancellation.</p>
              <p>If the Host cancels <b>30 calendar days or more</b> before the event, The Anchor will refund the deposit less a 5% administration deduction calculated from the deposit and any direct costs, supplier charges, staffing costs, special-order items, payment costs or other costs already incurred or committed in connection with the booking.</p>
              <p>If the Host cancels <b>less than 30 calendar days</b> before the event, The Anchor may retain up to the full deposit to cover reasonable losses and costs arising from the cancellation, including lost availability, administration, staffing, supplier costs, special-order items and other committed costs. The Anchor will not retain more than is reasonable in the circumstances and will not charge twice for the same loss.</p>
              <p>If the Host fails to attend, fails to pay the balance by the due date, or fails to provide essential final details after reminder and General Manager review, The Anchor may treat the booking as cancelled by the Host and apply this cancellation policy.</p>
              <p>Cancellation does not release the Host from sums already due or reasonably incurred before cancellation. Any balance paid for services not provided will be reviewed and refunded where appropriate, less any sums The Anchor is entitled to retain or recover under this Agreement or applicable law. Where required by law, The Anchor will take reasonable steps to reduce its losses, including re-selling the date where practical.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Date changes</p>
              <p>Date changes must be requested in writing and are subject to availability. A date change is not confirmed unless The Anchor confirms it in writing. Where a date change is requested at least 14 calendar days before the event, The Anchor will make reasonable efforts to accommodate the request if a suitable date is available. The Host remains responsible for any financial impact, including supplier, entertainer, staffing, stock, special-order, administration and price increase costs.</p>
              <p>A request made less than 14 calendar days before the event may be refused or treated as cancellation unless The Anchor agrees otherwise in writing.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Payment and final details</p>
              <p>The full event balance must be paid no later than <b>14 calendar days</b> before the event unless otherwise stated in this contract. Final guest numbers, catering choices, supplier details, entertainment details, decoration plans, running order, allergy information, dietary requirements and accessibility requirements must also be confirmed by that date.</p>
              <p>After the final details deadline, The Anchor may commit staffing, catering, stock and suppliers based on the information provided. Reductions after the deadline do not automatically reduce the event price. Increases are subject to capacity, staffing, stock, supplier availability and any additional charges. Late requirements cannot always be guaranteed, but The Anchor will consider reasonable adjustments and practical changes where possible.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Additional charges</p>
              <p>The Host must pay any agreed additional charges and any reasonable costs caused by the Host, guests, suppliers, entertainers or contractors.</p>
              <p>Approved high-power or amplified equipment, including DJ, band, lighting, inflatable, bouncy castle or similar equipment, attracts a <b>£25 electricity charge</b>. The Anchor may refuse, limit, disconnect or require removal of equipment that is unsafe, excessive, not PAT-tested where applicable, likely to overload circuits, likely to cause nuisance, or not approved in advance.</p>
              <p>Additional staffing, where required or agreed, is charged at <b>£20 per staff-hour</b> unless agreed otherwise in writing. Extra venue hire time is subject to availability, General Manager approval and the applicable space hire rate. Specialist cleaning, damage, missing items, supplier costs and special-order costs may be charged at the reasonable cost incurred. Any proposed deduction from the deposit will be documented and discussed with the Host before it is made.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Outside food and external catering</p>
              <p>Outside food, self-catering and external caterers are allowed only with prior written approval from The Anchor. Where outside food is approved, the Host must sign the self-catering and outside food responsibility agreement before the event.</p>
              <p>The Anchor provides no kitchen access, food preparation facilities, heating facilities, refrigeration, freezer space or storage for outside food. Slow cookers, hot plates, heated trays and similar equipment are not permitted. The Host and any external caterer are responsible for the purchase, preparation, transport, storage, presentation, service, allergen information, safety and removal of outside food, and outside food and associated rubbish must be removed at the end of the event unless The Anchor agrees otherwise in writing.</p>
              <p>External caterers must be pre-approved and must provide documents requested by The Anchor no later than 14 calendar days before the event, including public liability insurance, food hygiene evidence, food business registration where applicable, risk assessments, method statements and allergen information.</p>
            </div>
          </div>
        </div>
        ${runFoot(regShort, 'Page')}
      </div>
    </section>

    <!-- ===== CONTRACT PAGE: terms (2 of 2) + company ===== -->
    <section class="sheet" data-doc="contract">
      <div class="sheet-inner">
        ${runHead('Private booking contract', `Ref <b>${ref}</b>`)}
        <div class="body">
          <p class="section-label">Terms &amp; conditions (continued)</p>
          <div class="tc-cols">
            <div class="tc-sec">
              <p class="tc-h">Entertainment &amp; equipment</p>
              <p>Entertainment, DJs, bands, live music, recorded music, karaoke, quizzes, inflatables, AV equipment and other external equipment must be approved in advance. The Host must provide supplier details and required documents no later than 14 calendar days before the event. The Anchor may refuse entry to any unapproved supplier or equipment.</p>
              <p>Equipment requiring electricity must be approved in advance, safe, well maintained and PAT-tested where applicable. The Anchor may refuse, limit, disconnect or require removal of unsafe, excessive or unapproved equipment. All entertainment and equipment must comply with the premises licence, noise controls, public nuisance requirements, safety requirements, setup and clear-down times, and staff instructions.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Decoration and setup</p>
              <p>Decoration plans must be agreed in advance. No unapproved furniture, equipment, decorations, fixtures or fittings are permitted. Confetti cannons, glitter, glue dots, Sellotape, adhesive tape, Blu Tack, nails, screws, staples, pins, tacks, smoke, powder, pyrotechnics, flame effects, staining products and messy reveal products are not permitted. Open flames are not permitted except brief cake candles under adult supervision.</p>
              <p>Decorations must not damage the premises, block exits, obstruct walkways, cover signs, interfere with fire equipment, affect other guests, create a nuisance or breach the premises licence. Set-up and clear-down must be completed within the allocated periods unless The Anchor agrees otherwise in writing; extra time is subject to availability and additional charges.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Licensing, alcohol and conduct</p>
              <p>The event is subject to the premises licence, licensing law, staff discretion and the licensing objectives. <b>Alcohol:</b> 11.00&ndash;00.00 Mon&ndash;Thu; 11.00&ndash;01.00 Fri&ndash;Sat; 12.00&ndash;23.30 Sun. <b>Live music/dancing:</b> 19.30&ndash;00.00 Mon&ndash;Sat; 19.30&ndash;23.30 Sun. <b>Recorded music:</b> 11.00&ndash;00.00 Mon&ndash;Sat; 12.00&ndash;23.30 Sun. <b>Late night refreshment:</b> 23.00&ndash;00.30 Mon&ndash;Thu; 23.00&ndash;01.30 Fri&ndash;Sat; 23.00&ndash;00.00 Sun. Seasonal or non-standard hours apply only where permitted by the premises licence and confirmed by The Anchor in writing.</p>
              <p>The Anchor operates <b>Challenge 25</b>. Anyone who appears under 25 may be asked for accepted photographic ID before being served alcohol, and anyone unable to provide accepted ID will be refused alcohol. The Anchor may lawfully refuse service, remove guests, stop music, close the bar or end the event early where reasonably necessary for licensing, safety, public nuisance, intoxication, illegal drugs, suspected underage drinking, suspected proxy purchasing, disorder, harassment, external alcohol, neighbour impact, safeguarding, staff welfare or breach of this Agreement.</p>
              <p>Illegal drugs are not permitted. Anyone bringing illegal drugs onto the premises will be asked to leave and may be reported to the police.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Children and supervision</p>
              <p>The Host is responsible for the conduct and supervision of all guests, including children and under-18s. The Anchor does not provide childcare or child supervision. Under-18s must be accompanied and supervised by responsible adults, and a guest under 18 may remain on the premises after 21.00 only if their parent is with them. Children are not allowed in the pool table area unless supervised by an adult.</p>
              <p>If responsible adults leave, under-18s in their care may be asked to leave. Children and under-18s must not obstruct normal service, disturb other guests, create safety issues or interfere with other bookings. Nothing in this clause excludes The Anchor&rsquo;s liability for its own negligence or legal duties.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Accessibility and allergies</p>
              <p>Please tell The Anchor about allergy, dietary and accessibility requirements as early as possible and no later than 14 calendar days before the event. The Anchor will make reasonable efforts to accommodate dietary and allergy requirements where it is providing food or drink. Allergen information for The Anchor&rsquo;s food and drink is available at the-anchor.pub.</p>
              <p>The Anchor will consider reasonable adjustments for disabled guests. Late requests may limit what can be arranged, but they will still be considered. The main pub area, dining room and garden have step-free access via a ramp or step-free route; the pool table area has a small step. The Anchor does not have accessible toilets &mdash; please discuss access needs with the General Manager before booking if this may affect your event.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Liability</p>
              <p>Nothing in this Agreement limits or excludes The Anchor&rsquo;s liability for death or personal injury caused by negligence, fraud or fraudulent misrepresentation, breach of statutory consumer rights that cannot lawfully be limited, or any other liability that cannot lawfully be excluded or restricted.</p>
              <p>Subject to that, The Anchor is not responsible for loss, damage, injury, delay, disruption or cost caused by the Host, guests, external suppliers, entertainers or contractors, or by events outside The Anchor&rsquo;s reasonable control. The Anchor is responsible for providing its services with reasonable care and skill, and is not responsible for arrangements or services supplied by the Host&rsquo;s own suppliers unless The Anchor has expressly agreed in writing to provide them.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Host responsibility and reimbursement</p>
              <p>The Host is responsible for the conduct of their guests, suppliers, entertainers and contractors. The Host must reimburse The Anchor for direct and reasonably foreseeable losses, costs, damages, claims, charges and expenses caused by the Host, guests, suppliers, entertainers or contractors, including breach of this Agreement, negligence, deliberate misconduct, damage, missing items, specialist cleaning, unauthorised overtime, external food issues, supplier failures, illegal drugs, external alcohol or breach of venue rules.</p>
              <p>This reimbursement obligation does not apply to the extent that the loss or cost was caused by The Anchor&rsquo;s own negligence, breach of contract, breach of statutory duty or other legal responsibility.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Force majeure and venue cancellation</p>
              <p>Neither party is liable for failure or delay caused by events beyond its reasonable control, including fire, flood, severe weather, power failure, epidemic, act of terrorism, civil disorder, strike, government restriction, licensing restriction or serious safety issue. If the event cannot proceed because of such an event, The Anchor may offer a reasonable alternative date where possible; if no alternative can be agreed, any refund will be assessed according to the services not provided, costs already incurred or committed, and applicable law.</p>
              <p>If The Anchor cancels the booking for reasons not caused by the Host and not caused by an event outside The Anchor&rsquo;s reasonable control, The Anchor will offer a reasonable alternative date where possible or refund sums paid for services not provided. The Anchor is not responsible for third-party costs incurred by the Host unless caused by The Anchor&rsquo;s breach or negligence.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Complaints</p>
              <p>Complaints should be sent to ${company.email} or to ${company.address}. The Anchor will acknowledge complaints within 3 working days and aims to provide a full response within 10 working days; if more time is needed, The Anchor will explain why and give a revised response date. Complaints are handled by the General Manager. If a complaint cannot be resolved, either party may use the courts of England and Wales.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Privacy</p>
              <p>The Anchor uses personal data to handle enquiries, manage and deliver bookings, take payments, send booking communications, manage safety and licensing obligations, record allergy, dietary and accessibility requirements, handle complaints, resolve disputes and meet legal and accounting obligations. Where necessary, The Anchor may share relevant information with staff, approved suppliers, payment providers, professional advisers, insurers, licensing authorities, police or other authorities.</p>
              <p>Marketing consent is separate from booking acceptance and can be withdrawn at any time. For more information, including retention periods and data rights, see the privacy notice at ${company.privacyNoticeUrl}.</p>
            </div>
            <div class="tc-sec">
              <p class="tc-h">Governing law</p>
              <p>This Agreement is governed by the laws of <b>England and Wales</b>. The courts of England and Wales have jurisdiction, subject to any mandatory consumer rights that apply.</p>
            </div>
          </div>

          <p class="addr" style="margin-top:4mm;"><b>${company.name}</b> &middot; Company registration number ${company.registrationNumber} &middot; VAT number ${company.vatNumber}<br>${company.address} &middot; ${company.phone} &middot; ${company.email} &middot; Privacy notice: ${company.privacyNoticeUrl}</p>
        </div>
        ${runFoot(regShort, 'Page')}
      </div>
    </section>
${hasOwnFood ? `
    <div class="doc-divider">Optional annex &middot; self-catering and outside food agreement</div>

    <!-- ===== ANNEX — self-catering and outside food responsibility agreement (separate signature) ===== -->
    <section class="sheet" data-doc="waiver">
      <div class="sheet-inner">
        ${runHead('Self-catering &amp; outside food agreement', `Optional annex &middot; Ref <b>${ref}/W</b>`)}
        <div class="body">
          <p class="cover-kicker">Optional annex &middot; complete only where outside food, self-catering, cake or external catering is approved</p>
          <h1 class="cover-title" style="font-size:23px; margin-bottom:1.2mm;">Self-catering and outside food responsibility agreement</h1>
          <p class="cover-script" style="font-size:15px; margin-bottom:2.4mm;">Signed separately from the private booking contract</p>

          <div class="tc" style="margin-bottom:2.4mm;">
            <p>This self-catering and outside food responsibility agreement is entered into between the undersigned Event Organiser and <b>${company.name}</b> (&ldquo;The Anchor&rdquo;). It applies where the Event Organiser provides, arranges or allows any outside food at The Anchor, including self-catered food, external caterer food, buffet food, hot food, cakes or other food not supplied by The Anchor. By signing, the Event Organiser confirms that they understand and accept responsibility for outside food at the event, subject to the limits set out below.</p>
          </div>

          <ol class="contract" style="columns:2; column-gap:7mm;">
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Responsibility for outside food</h2>
              <ol class="sub">
                <li>The Event Organiser is responsible for the purchase, preparation, cooking, transport, storage, temperature control, presentation, service, allergen information, safety, removal and disposal of all outside food.</li>
                <li>The Event Organiser must ensure that outside food is safe for consumption and handled in line with all applicable food safety requirements and good hygiene practice.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">No facilities provided</h2>
              <ol class="sub">
                <li>The Anchor provides no kitchen access, food preparation facilities, heating facilities, refrigeration, freezer space or storage for outside food.</li>
                <li>Slow cookers, hot plates, heated trays and similar equipment are not permitted.</li>
                <li>Outside food must be brought to the venue at the start of the event, kept safe by the Event Organiser or their caterer, and removed at the end of the event.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">External caterers</h2>
              <ol class="sub">
                <li>Any external caterer must be approved by The Anchor before the event. The Event Organiser must provide all documents requested by The Anchor no later than 14 calendar days before the event, including public liability insurance, food hygiene evidence, food business registration where applicable, risk assessments, method statements and allergen information.</li>
                <li>The Anchor may refuse entry to any caterer or food provider that has not been approved.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Food safety and disposal</h2>
              <ol class="sub">
                <li>The Event Organiser must take all reasonable precautions to keep food safe, including safe transport, temperature control, protection from contamination, safe service and prompt disposal of unsafe food.</li>
                <li>As a house rule, outside food must not be left at room temperature for more than <b>two hours</b> unless the Event Organiser or caterer can demonstrate that it is being kept safely. Food that appears unsafe may be required to be removed or disposed of.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Allergens</h2>
              <ol class="sub">
                <li>The Event Organiser must provide accurate allergen information for outside food and must make that information available to attendees.</li>
                <li>The 14 regulated allergen groups are celery, cereals containing gluten, crustaceans, eggs, fish, lupin, milk, molluscs, mustard, peanuts, sesame, soybeans, sulphur dioxide and sulphites, and tree nuts.</li>
                <li>The Event Organiser must not suggest that The Anchor has prepared, checked or approved allergen information for outside food unless The Anchor has expressly confirmed this in writing.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Attendee notice</h2>
              <ol class="sub">
                <li>The Event Organiser must ensure that attendees understand which food is outside food and that The Anchor has not prepared, stored, heated, chilled or served that food unless expressly agreed in writing.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Cleaning and rubbish</h2>
              <ol class="sub">
                <li>The Event Organiser is responsible for keeping the outside food area clean during the event and for removing all outside food, packaging, leftovers and associated rubbish at the end of the event unless The Anchor agrees otherwise in writing.</li>
                <li>Additional cleaning or rubbish removal caused by outside food may be charged to the Event Organiser and may be deducted from the booking and damage deposit.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Liability and reimbursement</h2>
              <ol class="sub">
                <li>The Event Organiser must reimburse The Anchor for direct and reasonably foreseeable losses, costs, claims, damages and expenses caused by outside food, external caterers or the Event Organiser&rsquo;s failure to comply with this agreement.</li>
                <li>Nothing in this agreement excludes or limits The Anchor&rsquo;s liability for death or personal injury caused by its negligence, fraud or fraudulent misrepresentation, breach of statutory duty, breach of statutory consumer rights that cannot lawfully be limited, or any other liability that cannot lawfully be excluded or restricted.</li>
                <li>This agreement does not make The Anchor responsible for outside food that it has not supplied, prepared, stored, heated, chilled or served.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Insurance</h2>
              <ol class="sub">
                <li>The Anchor&rsquo;s insurance does not provide cover for the Event Organiser&rsquo;s outside food arrangements. The Event Organiser and any external caterer should consider appropriate insurance.</li>
              </ol>
            </li>
            <li style="break-inside:avoid;">
              <h2 class="clause-h">Governing law</h2>
              <ol class="sub">
                <li>This agreement is governed by the laws of England and Wales. The courts of England and Wales have jurisdiction, subject to any mandatory consumer rights that apply.</li>
              </ol>
            </li>
          </ol>

          <p class="sign-intro" style="margin:2.6mm 0 2.2mm;">By signing below, the Event Organiser confirms agreement to the terms above. <b>This signature is separate from, and additional to, the signature on the private booking contract.</b></p>

          <div class="sign-grid">
            <div class="sign-card">
              <p class="sign-card-h">Event details</p>
              <p class="sign-card-sub">Completed by the Event Organiser</p>
              <div class="sf"><div class="sf-rule"><span class="sf-v">${eventDate}</span></div><span class="sf-cap">Event date</span></div>
              <div class="sf" style="margin-bottom:0;"><div class="sf-rule"><span class="sf-v">${waiverEventDetails}</span></div><span class="sf-cap">Event details</span></div>
            </div>
            <div class="sign-card">
              <p class="sign-card-h">Signed by the Event Organiser</p>
              <p class="sign-card-sub">Self-catering and outside food responsibility agreement</p>
              ${signingSlots ? signatureSlot(WAIVER_SLOT_ORGANISER) : `<div class="sf"><div class="sf-rule"><span class="sf-v">${safeCustomerName}</span></div><span class="sf-cap">Event organiser&rsquo;s name</span></div>
              <div class="sf-row">
                <div class="sf" style="margin-bottom:0;"><div class="sf-rule tall"></div><span class="sf-cap">Signature</span></div>
                <div class="sf" style="margin-bottom:0;"><div class="sf-rule tall"></div><span class="sf-cap">Date</span></div>
              </div>`}
            </div>
          </div>
        </div>
        ${runFoot(regWaiver, 'Waiver page', false)}
      </div>
    </section>
` : ''}
  </div>

  <script>
    (function(){
      ['contract','waiver'].forEach(function(doc){
        var sheets = document.querySelectorAll('.sheet[data-doc="' + doc + '"]');
        var total = sheets.length;
        sheets.forEach(function(sheet, i){
          var no = sheet.querySelector('.pageno');
          var tot = sheet.querySelector('.pagetot');
          if (no) no.textContent = i + 1;
          if (tot) tot.textContent = total;
        });
      });
    })();
  </script>

</body>
</html>`
}
