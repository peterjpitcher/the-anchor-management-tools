// Zero-hours casual worker agreement: print-ready A4 template. Structure/CSS
// were adapted from the design handoff; clause copy is maintained here by the
// business (current wording: the 10 December 2026 draft with the 11 December 2026
// changes). Per-worker values are merged via the AgreementFields object; Schedule 2
// (Young Worker Schedule) is appended only when data.includeYoungWorkerSchedule is true.
import { STAFF } from '@/lib/brand/palette'
import type { WorkerAgreementData } from './worker-agreement'

interface AgreementFields {
  year: string
  initials: string
  agreementDate: string
  workerName: string
  workerAddress: string
  workerEmail: string
  dobLine: string
  jobTitle: string
  startDate: string
  hourlyRate: string
  nmwBand: string
  youngWorker: string
  managerName: string
  managerEmail: string
}

function esc(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Merged value as finished text, or a blank fill-in line when empty. */
function field(value: string): string {
  const trimmed = (value ?? '').trim()
  return trimmed ? esc(trimmed) : '<span class="fill"></span>'
}

/** Rewrite the running-footer page number and total for one sheet. */
function numberSheet(sheet: string, pageNo: number, total: number): string {
  return sheet
    .replace(/(<b class="pageno">)\d+(<\/b>)/, `$1${pageNo}$2`)
    .replace(/(<b class="pagetot">)\d+(<\/b>)/, `$1${total}$2`)
}

// Colours come from STAFF. The screen-only stage around the sheets is dark and STAFF has no
// on-dark set, so the stage uses STAFF.text as its backdrop and the light neutrals for its copy.
const STYLE = `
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
  a{ color:${STAFF.primary}; text-decoration:none; }
  a:hover{ color:${STAFF.primaryHover}; }

  /* ---------- screen scaffolding (hidden on print) ---------- */
  .screen-note{ color:${STAFF.border}; font-size:13.5px; text-align:center; padding:24px 16px 4px; line-height:1.6; }
  .screen-note strong{ color:${STAFF.surface}; font-weight:600; }
  .screen-note .sub{ display:block; color:${STAFF.textSubtle}; font-size:12px; margin-top:5px; }
  .toolbar{ text-align:center; padding:6px 0 2px; }
  .print-btn{
    font-family:var(--font-body); font-weight:600; font-size:13px;
    color:${STAFF.primaryFg}; background:${STAFF.primary}; border:0; border-radius:999px;
    padding:9px 22px; cursor:pointer; letter-spacing:.01em;
  }
  .print-btn:hover{ background:${STAFF.primaryHover}; }
  .stage{ display:flex; flex-direction:column; align-items:center; gap:10mm; padding:22px 0 70px; }

  /* ---------- A4 sheet ---------- */
  .sheet{
    width:210mm; height:297mm; background:var(--paper);
    padding:11mm 12mm; position:relative; display:flex; flex-direction:column;
    overflow:hidden; box-shadow:0 16px 46px rgba(0,0,0,.42);
  }
  .sheet::after{ content:""; position:absolute; inset:5mm; border:1px solid var(--ink); pointer-events:none; z-index:1; }
  .sheet-inner{ position:relative; z-index:2; display:flex; flex-direction:column; height:100%; }

  /* ---------- running header (every page) ---------- */
  .run-head{ display:flex; align-items:flex-end; justify-content:space-between; gap:8mm; padding-bottom:2.2mm; border-bottom:1px solid var(--ink); }
  .run-head-logo{ height:8mm; width:auto; display:block; }
  .run-head-meta{ text-align:right; line-height:1.3; }
  .doc-kind{ display:block; font-family:var(--font-display); font-size:13px; color:var(--ink); line-height:1.05; letter-spacing:-.01em; }
  .doc-ref{ display:block; font-size:8.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-mute); margin-top:1.2mm; }
  .doc-ref b{ color:var(--ink-soft); font-weight:600; }

  /* ---------- body region ---------- */
  .body{ flex:1 1 auto; padding-top:3.6mm; min-height:0; }

  /* ---------- cover block ---------- */
  .cover-kicker{ font-weight:600; font-size:9px; letter-spacing:.22em; text-transform:uppercase; color:var(--ink-mute); margin:0 0 2.6mm; }
  .cover-title{ font-family:var(--font-display); font-weight:400; font-size:42px; line-height:1.03; color:var(--ink); letter-spacing:-.02em; margin:0 0 2.4mm; }
  .cover-script{ font-family:var(--font-script); font-size:24px; color:var(--ink-soft); line-height:1; margin:0 0 7mm; }

  .meta{ display:grid; grid-template-columns:repeat(3,1fr); border:1px solid var(--ink); margin:0 0 7mm; }
  .meta-cell{ padding:3.6mm 4.2mm; border-right:1px solid var(--rule); }
  .meta-cell:last-child{ border-right:0; }
  .meta-label{ font-weight:600; font-size:8.5px; letter-spacing:.14em; text-transform:uppercase; color:var(--ink-mute); margin:0 0 1.8mm; }
  .meta-value{ font-size:12.5px; font-weight:500; color:var(--ink); margin:0; line-height:1.3; }

  /* ---------- generic blocks ---------- */
  .section-label{ font-weight:700; font-size:10px; letter-spacing:.2em; text-transform:uppercase; color:var(--ink); margin:0 0 2.6mm; padding-bottom:1.4mm; border-bottom:1px solid var(--rule); }
  .lead{ font-size:13px; line-height:1.58; color:var(--ink-soft); margin:0 0 5mm; }
  .lead b{ color:var(--ink); font-weight:600; }

  /* parties on cover */
  .party{ display:flex; gap:5mm; margin:0 0 3.6mm; }
  .party-no{ font-family:var(--font-display); font-size:17px; line-height:1.1; color:var(--ink); flex-shrink:0; width:8mm; }
  .party-body{ font-size:13px; line-height:1.5; color:var(--ink-soft); margin:0; }
  .party-body b{ color:var(--ink); font-weight:600; }
  .party-body .role{ display:block; font-size:10.5px; letter-spacing:.14em; text-transform:uppercase; color:var(--ink-mute); font-weight:600; margin-bottom:1mm; }

  /* ---------- numbered clauses (auto 1 / 1.1 / a.) ---------- */
  ol.contract{ list-style:none; margin:0; padding:0; counter-reset:l1; }
  ol.contract > li{ counter-increment:l1; margin:0 0 2.9mm; }
  ol.contract > li:last-child{ margin-bottom:0; }
  .clause-h{ position:relative; padding-left:8.5mm; font-weight:700; font-size:12px; color:var(--ink); margin:0 0 1.3mm; line-height:1.2; }
  .clause-h::before{ content:counter(l1) "."; position:absolute; left:0; top:0; width:7.5mm; font-weight:700; }

  ol.sub{ list-style:none; margin:0; padding:0; counter-reset:l2; }
  ol.sub > li{ counter-increment:l2; position:relative; padding-left:9.5mm; font-size:10.9px; line-height:1.4; color:var(--ink-soft); margin:0 0 1mm; }
  ol.sub > li::before{ content:counter(l1) "." counter(l2); position:absolute; left:0; top:0; font-weight:600; color:var(--ink); }
  ol.sub > li:last-child{ margin-bottom:0; }
  ol.sub b{ color:var(--ink); font-weight:600; }

  ol.sub2{ list-style:none; margin:1mm 0 0.4mm; padding:0; counter-reset:l3; }
  ol.sub2 > li{ counter-increment:l3; position:relative; padding-left:7mm; font-size:10.9px; line-height:1.4; color:var(--ink-soft); margin:0 0 0.7mm; }
  ol.sub2 > li::before{ content:counter(l3, lower-alpha) "."; position:absolute; left:0; top:0; font-weight:600; color:var(--ink); }

  .clause-p{ padding-left:8.5mm; font-size:10.9px; line-height:1.4; color:var(--ink-soft); margin:0; }

  /* bullet mini-lists: inline compact */
  .mini-list{ list-style:none; margin:0.8mm 0 0.4mm; padding:0; display:flex; flex-wrap:wrap; gap:0.6mm 4mm; }
  .mini-list li{ position:relative; padding-left:5mm; font-size:10.9px; line-height:1.35; color:var(--ink-soft); }
  .mini-list li::before{ content:"\\2013"; position:absolute; left:0; color:var(--ink-mute); }

  /* callout note */
  .note{ margin:3mm 0 0; padding:2.6mm 4mm; border-left:2px solid var(--ink); background:${STAFF.surfaceHover}; font-size:11px; line-height:1.5; color:var(--ink-soft); }
  .note b{ color:var(--ink); font-weight:600; }

  /* internal-use note (grey) */
  .internal{ margin:3.4mm 0 0; padding:3mm 4mm; border:1px solid var(--ink); background:${STAFF.surfaceHover}; }
  .internal-h{ font-weight:700; font-size:9px; letter-spacing:.16em; text-transform:uppercase; color:var(--ink); margin:0 0 1.6mm; }
  .internal-p{ font-size:11px; line-height:1.5; color:var(--ink-soft); margin:0; }
  .internal-p b{ color:var(--ink); font-weight:600; }

  /* ---------- placeholder field spans ---------- */
  .ph{ font-weight:600; color:var(--ink); background:${STAFF.surfaceHover}; border:1px solid ${STAFF.borderStrong}; border-radius:2px; padding:0 2px; font-style:normal; white-space:nowrap; }

  /* ---------- particulars table ---------- */
  .ptable{ width:100%; border-collapse:collapse; margin:0 0 3mm; }
  .ptable th, .ptable td{ border:1px solid var(--rule); padding:2.4mm 3mm; text-align:left; vertical-align:top; font-size:11px; line-height:1.4; color:var(--ink-soft); }
  .ptable th{ width:42%; font-weight:600; color:var(--ink); background:${STAFF.surface2}; }
  .ptable td b{ color:var(--ink); font-weight:600; }

  /* schedule intro */
  .sched-kicker{ font-weight:600; font-size:9px; letter-spacing:.2em; text-transform:uppercase; color:var(--ink-mute); margin:0 0 2mm; }
  .sched-title{ font-family:var(--font-display); font-weight:400; font-size:28px; line-height:1.05; color:var(--ink); letter-spacing:-.02em; margin:0 0 2.4mm; }
  .sched-lead{ font-size:12px; line-height:1.5; color:var(--ink-soft); margin:0 0 4mm; }
  .sched-lead b{ color:var(--ink); font-weight:600; }

  /* ---------- signature blocks ---------- */
  .sign-intro{ font-size:12px; line-height:1.5; color:var(--ink-soft); margin:0 0 5mm; }
  .sign-grid{ display:grid; grid-template-columns:1fr 1fr; gap:6mm; margin:0 0 5mm; }
  .sign-card{ border:1px solid var(--ink); padding:4.6mm 4.8mm 3.6mm; }
  .sign-card-h{ font-weight:700; font-size:9.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink); margin:0 0 1.4mm; line-height:1.35; }
  .sign-card-sub{ font-size:10.5px; color:var(--ink-mute); line-height:1.4; margin:0 0 8mm; min-height:7mm; }
  .sign-line{ margin:0 0 4.4mm; }
  .sign-rule{ border-bottom:1px solid var(--ink); height:6.6mm; }
  .sign-cap{ font-size:8.5px; letter-spacing:.1em; text-transform:uppercase; color:var(--ink-mute); margin:1.2mm 0 0; }
  .sign-two{ display:grid; grid-template-columns:1fr 1fr; gap:5mm; }

  /* ---------- running footer (every page) ---------- */
  .run-foot{ margin-top:auto; padding-top:2.4mm; border-top:1px solid var(--ink); display:flex; align-items:center; justify-content:space-between; gap:6mm; }
  .foot-reg{ font-size:8.5px; line-height:1.4; color:var(--ink-mute); max-width:118mm; }
  .foot-reg b{ color:var(--ink-soft); font-weight:600; }
  .foot-right{ display:flex; align-items:center; gap:7mm; flex-shrink:0; }
  .foot-init{ font-size:8.5px; letter-spacing:.06em; text-transform:uppercase; color:var(--ink-mute); display:flex; align-items:center; gap:2.4mm; white-space:nowrap; }
  .init-box{ display:inline-block; width:12mm; height:6mm; border:1px solid var(--ink); vertical-align:middle; }
  .foot-page{ font-size:9px; letter-spacing:.06em; color:var(--ink-soft); white-space:nowrap; }
  .foot-page b{ color:var(--ink); font-weight:600; }

  /* ---------- print ---------- */
  @media print{
    @page{ size:A4 portrait; margin:0; }
    body{ background:${STAFF.surface}; }
    .screen-note,.toolbar{ display:none !important; }
    .stage{ display:block; padding:0; gap:0; }
    .sheet{ box-shadow:none; break-after:page; }
    .sheet:last-child{ break-after:auto; }
    .note,.internal{ background:${STAFF.surfaceHover} !important; }
    .ph{ background:${STAFF.surfaceHover} !important; }
    .ptable th{ background:${STAFF.surface2} !important; }
  }


  /* merged / blank field helpers */
  .fill{ display:inline-block; min-width:32mm; border-bottom:1px solid var(--ink); height:1.05em; vertical-align:baseline; }

  /* proper bullet list (multi-column so long topic lists stay compact) */
  .blist{ list-style:none; margin:1.2mm 0 0.4mm; padding:0; column-width:44mm; column-gap:7mm; }
  .blist li{ position:relative; padding-left:4mm; font-size:10.9px; line-height:1.35; color:var(--ink-soft); break-inside:avoid; margin:0 0 0.8mm; }
  .blist li::before{ content:"\\2022"; position:absolute; left:0; color:var(--ink-mute); font-weight:700; }
`

/** Page chrome shared by every sheet: running header, body, running footer with initials boxes. */
interface SheetOptions {
  label: string
  kind?: string
  body: string
  /** The cover and signature pages carry the full trading address and contact line. */
  fullFooter?: boolean
}

function sheet(F: AgreementFields, logo: string, o: SheetOptions): string {
  const reg = o.fullFooter
    ? '<b>Orange Jelly Limited</b> trading as The Anchor &middot; The Anchor, Horton Road, Stanwell Moor Village, Surrey, TW19 6AQ &middot; Registered in England &amp; Wales no. 10537179 &middot; 01753 682707 &middot; manager@the-anchor.pub'
    : '<b>Orange Jelly Limited</b> trading as The Anchor &middot; Registered in England &amp; Wales no. 10537179 &middot; VAT 315 2036 47'
  return `
<section class="sheet" data-screen-label="${o.label}">
      <div class="sheet-inner">
        <header class="run-head">
          <img class="run-head-logo" src="${logo}" alt="The Anchor">
          <div class="run-head-meta">
            <span class="doc-kind">${o.kind ?? 'Zero-hours casual worker agreement'}</span>
            <span class="doc-ref">Ref <b>ANC/CWA/${F.year}/${F.initials}</b></span>
          </div>
        </header>

        <div class="body">${o.body}
        </div>

        <footer class="run-foot">
          <p class="foot-reg">${reg}</p>
          <div class="foot-right">
            <span class="foot-init">Initials <span class="init-box"></span> <span class="init-box"></span></span>
            <span class="foot-page">Page <b class="pageno">1</b> of <b class="pagetot">1</b></span>
          </div>
        </footer>
      </div>
    </section>`
}

interface Clause {
  title: string
  subs: string[]
}

/**
 * Clauses 1 to 22. The wording is the 10 December 2026 draft with the 11 December 2026 changes
 * (tasks/spec-2026-12-11-staff-agreement.md). Numbers come from the CSS counters, so a sub-clause
 * must never be added or removed without checking every "clause x.y" reference in this list.
 */
const CLAUSES: Clause[] = [
  {
    title: 'Parties and meaning of terms',
    subs: [
      'This agreement is between Orange Jelly Limited, trading as The Anchor (company number 10537179), registered in England and Wales, registered office c/o Asml Tax &amp; Accounting Ltd, College House, 17 King Edwards Road, Ruislip, Middlesex HA4 7AE, trading address The Anchor, Horton Road, Stanwell Moor Village, Surrey TW19 6AQ (“we”, “us”), and the person named as the worker in Schedule 1 (“you”).',
      'A shift offer is an invitation to work on specified terms. A confirmed shift, also called an assignment, is a shift you have accepted, or that is treated as accepted, under clause 4. The management app is our staff and rota system. An agreed written reply can be made through the portal, by message, by email or on paper.',
      'Schedule 1 records your individual particulars. Schedule 2 adds safeguards for staff under 18 who are above compulsory school age. Keyholding is covered by a separate keyholder agreement, which you sign only if we appoint you as a keyholder.',
    ],
  },
  {
    title: 'How casual work operates',
    subs: [
      'The parties intend you to have worker status under section 230(3)(b) of the Employment Rights Act 1996, and not employee status. Your actual legal status will ultimately depend on applicable law and how the arrangement operates in practice.',
      'We are not obliged to offer you any work, and you are not obliged to accept any work we offer. There are no guaranteed minimum hours or fixed working days, and you need not be available between confirmed shifts. Declining an offer will not itself be treated as misconduct or result in a penalty.',
      'If we come to rely on a regular pattern, either of us can ask to review the terms and record any agreed regular hours in writing. You are free to work elsewhere under clause 17.2.',
    ],
  },
  {
    title: 'Your written particulars and statutory leave',
    subs: [
      'Your start date, role, rate, place of work, training requirements and any earlier continuous employment are recorded in Schedule 1. We give you these particulars by the start of work, including any compulsory induction. The arrangement has no fixed end date. No collective agreement affects these terms.',
      'Shifts may be offered on any day, including Sundays and public holidays, and may involve evenings or nights. Your working days and hours are those you accept, subject to clauses 9 and 10. We do not require you to accept overtime. We may offer an off-site event at a location specified in the offer. There is no general obligation to relocate or work outside the UK.',
      'In addition to annual leave and sick pay, we provide statutory time off and statutory payments for which you qualify. Depending on your status and the relevant eligibility rules, these can include maternity, adoption, paternity, shared parental, neonatal care and parental bereavement leave and pay, paid time off for qualifying antenatal or adoption appointments, and bereaved partner’s paternity leave. Leave and pay have separate qualifying conditions. Entitlements such as unpaid parental leave, carer’s leave and time off for dependants also apply where you qualify. There is no enhanced contractual family leave pay unless recorded in Schedule 1.',
      'Request annual leave in the management app. To ask about other leave, give notice or request the relevant rules in writing, contact Billy Summers or Peter Pitcher using clause 21. We will provide the applicable eligibility rules, notice requirements and payment details. Current statutory guidance is available at GOV.UK time off and leave. The staff handbook, privacy notice and pension information are available from the contacts in Schedule 1. You may ask for a paper or electronic copy.',
    ],
  },
  {
    title: 'Offering shifts and confirming the rota',
    subs: [
      'We aim to publish the rota at least 14 days ahead. Each shift in the management app shows the date, start and finish times, any unpaid break, and the date by which you must decline it if you cannot work it. If a shift has a different role or pay rate, we tell you before it is confirmed.',
      'You can accept or decline each shift in the management app. When you decline, the app asks for a short reason to help us plan; it will not count against you. You have until 14 days (two weeks) before a shift starts to decline it. If you have not declined an offered shift by then, it is automatically treated as accepted and becomes a confirmed shift. The management app keeps a record of each shift you accept or decline, with the date and time, and you can see it there. If you agree shifts face to face or by telephone, we will record the dates and times and ask you to confirm them in writing.',
      'If we first offer you a shift less than 14 days before it starts, you have 48 hours from the offer, or until the shift starts if that is sooner, to decline it. If you have not declined it by then, it is treated as accepted.',
      'You must attend each confirmed shift. If you cannot work it for personal reasons (not those listed below), you must first try to find a suitably trained colleague to cover it, and tell the duty manager who will cover. The duty manager approves the swap and moves the shift in the management app; it does not happen until then. We will check that the colleague is trained for the role, and that the swap keeps within young-worker rules and working-time limits. Until a swap is approved you remain responsible for the shift. If you have tried and cannot find cover, tell the duty manager as early as possible and we will decide what to do. You do not have to find cover if you are sick, have an emergency, need time off for dependants, are on family or other statutory leave, or are on approved holiday. In those cases, follow clauses 3, 8 and 11 as they apply, and we will arrange cover. An unexplained failure to attend a confirmed shift may be addressed under clause 21 after we have heard your account.',
    ],
  },
  {
    title: 'Changes to confirmed shifts',
    subs: [
      'We will contact you directly as soon as practicable about a proposed change. A material change to the date, time, workplace, pay or duties requires your agreement. The confirmed shift continues on its original terms unless we agree the change or we tell you that we are cancelling it. We tell you by email or in the management app, and the rota keeps a history of changes.',
      'If we cancel a confirmed shift or end it early, we pay for all time you have actually worked and any time we required you to remain at the workplace. There is no contractual payment for cancelled or shortened hours. A greater entitlement under the law always applies.',
      'If you ask to be released and we agree, or you are unable to work through sickness or another protected absence, payment follows the applicable leave or sick pay rules and we pay for any time already worked. You will be paid for all required attendance, training, waiting at work, opening, closing and handovers as set out in clause 6.',
    ],
  },
  {
    title: 'Recording working time',
    subs: [
      'Clock in and out for each shift on the till or on the clock-in screen in the management app. If you start before the till is available, finish after it closes, work elsewhere or miss a clock entry, send the duty manager your actual start and finish times and breaks as soon as you can. We will check the record with you and correct it.',
      'We pay for all time worked. This includes required opening, locking up, alarm duties, call-outs, cashing up, handovers, meetings and training, and time we require you to wait at the workplace for work. Record those minutes even if they fall outside the rota. Ask before working extra time where practicable. A failure to get approval may be discussed separately from payment.',
      'Deliberately falsifying a time record may amount to gross misconduct.',
    ],
  },
  {
    title: 'Pay and payroll',
    subs: [
      'Your base hourly rate is in Schedule 1. We pay at least the statutory minimum applicable to your age and any qualifying apprenticeship. Your rate increases automatically when necessary to meet that minimum. We will confirm changes in writing.',
      'Holiday pay is calculated under clause 8. Any rolled-up holiday pay is additional to your base pay and shown separately on your payslip.',
      'Your usual hourly rate applies to evenings, weekends, bank holidays and overtime unless we agree a different rate in writing. We deduct PAYE income tax, National Insurance, pension contributions and other sums lawfully due, as applicable.',
      'The pay period runs from the 25th of one month to the 24th of the next. We pay on the last weekday of the month in which the period ends, or the preceding banking day if that weekday is a bank holiday. In December the pay period closes earlier, usually around the third week of the month, so our accountant can process payroll in time. We tell you the date in advance, hours you work after it are paid in January’s pay, and December’s payday stays the last weekday of December. We give you an itemised payslip showing your paid hours, earnings and deductions on or before payday.',
      'Send accurate time records promptly and tell a manager if your pay looks wrong. We will check and correct errors promptly.',
      'If we accidentally overpay you, we may recover the overpayment under clause 20 and applicable law. We will explain the calculation, consider any query and discuss reasonable repayment arrangements with you.',
      'Provide your P45 or the information required by HMRC’s starter checklist as applicable. We operate PAYE using HMRC’s rules and tax codes. Your tax is your own responsibility. Tell us straight away if your circumstances change, for example if you start or stop another job. If tax has not been correctly accounted for, sort it out with HMRC. Clause 17.2 deals with other work.',
    ],
  },
  {
    title: 'Holiday and holiday pay',
    subs: [
      'The leave year is 1 January to 31 December. Your statutory entitlement is up to 5.6 weeks’ paid leave per year, capped at 28 days. Bank holidays are normal trading days and fall within this entitlement if taken as holiday. Clause 8.2 applies unless clause 8.3 is ticked in Schedule 1.',
      'If your contracted paid hours in each pay period are wholly or mostly variable, or you otherwise meet the statutory part-year test, you accrue leave in hours. Each pay period, multiply hours worked by 12.07% and round to the nearest whole hour, rounding half an hour up. We pay an additional 12.07% of your total pay for work done in that period as rolled-up holiday pay. You can take the leave you earn. Its pay has already been included on your payslips.',
      'If neither test applies, your annual entitlement is 5.6 times your normal working week, subject to the cap in clause 8.1 and proportionate to the part of the leave year you work. We pay you when you take leave. The first four weeks are paid at normal remuneration, including regular additions required by law, and the remaining 1.6 weeks at basic pay. If your pay varies we apply the statutory averaging rules.',
      'Request holiday in the management app. Normally give at least twice the length of the requested leave plus one day in notice. We may agree shorter notice. We will confirm dates and arrange cover for approved leave. You can decline a shift offer without using holiday. To record time as annual leave, request it even if the rota has yet to be issued.',
      'We will give you a reasonable opportunity to take your leave, encourage you to use it and tell you in good time if unused leave may expire. You continue to accrue leave during sickness and statutory leave. Where you receive rolled-up holiday pay, we continue to pay it during those absences using the statutory averaging rules. Statutory carry-over applies, including where sickness or statutory family leave prevents you taking leave or we have failed to meet our obligations. Ask a manager for your balance. We keep holiday and holiday pay records for six years from creation.',
      'When you leave, we calculate entitlement earned up to your leaving date plus any valid carried-over leave, less leave already taken. For regular hours we use the proportion of the leave year elapsed while engaged. For irregular hours or part-year work we use the accrued hours under clause 8.2 including statutory accrual during absences. We pay the balance due for untaken entitlement at the statutory holiday rate, crediting any holiday pay already lawfully paid for the same entitlement.',
    ],
  },
  {
    title: 'Breaks and working time',
    subs: [
      'If you are 18 or over and work more than six hours in a day, take an uninterrupted break of at least 20 minutes during work, away from your workstation. Breaks are unpaid while you are free of duties. If your break is interrupted, record the time worked and tell the duty manager so they can arrange a full break or compensatory rest where the law permits.',
      'Adults are normally entitled to 11 consecutive hours’ rest between working days and at least 24 uninterrupted hours each week or 48 each fortnight. The usual maximum is an average of 48 hours a week across jobs, generally over 17 weeks. Any permitted adult opt-out must be separate and voluntary. Tell a manager if other work may affect these limits. We apply any night-work limits and offer health assessments where required.',
      'Schedule 2 sets out the rules for all workers under 18 who are above compulsory school age, including a 30-minute break when working more than four and a half hours.',
    ],
  },
  {
    title: 'Young workers and alcohol',
    subs: [
      'If you are under 18 and have reached compulsory school-leaving age, Schedule 2 applies until your 18th birthday. In England you normally reach school-leaving age on the last Friday in June of the school year in which you turn 16. We will check the date before offering work. Anyone still of compulsory school age requires a separate assessment of permitted duties, hours, risk assessment and local authority permit requirements. This agreement and Schedule 2 are for staff above compulsory school age.',
      'Before your first shift we will tell you who will supervise you, which duties you can carry out and who can approve alcohol sales. Alcoholic staff drinks, keyholding and unsupervised opening or closing are restricted to staff aged 18 or over.',
    ],
  },
  {
    title: 'Sickness and absence',
    subs: [
      'If you cannot attend an accepted shift, call Billy Summers on 07956 315214, Peter Pitcher on 07990 587315 or the duty manager on 01753 682707 as soon as reasonably practicable. Aim to give four hours’ notice where possible. If you cannot phone, use another reasonable method or ask someone to contact us. Keep us informed about your likely return.',
      'You can self-certify for the first seven calendar days of sickness. Provide a fit note if sickness lasts longer. We pay Statutory Sick Pay from your first qualifying day of sickness if you are eligible. The four-hour staffing request and any return-to-work form do not determine your entitlement. There is no additional contractual sick pay.',
      'We consider absence individually, make reasonable adjustments where required and respect protected leave. We will not penalise you for exercising your statutory rights.',
      'Report symptoms that could contaminate food to the duty manager before you handle food or enter a food-handling area. If you have diarrhoea or vomiting you must normally stay away from work with or around open food until at least 48 hours after symptoms stop naturally. A manager will discuss suitable alternative duties where available.',
    ],
  },
  {
    title: 'Initial review period',
    subs: [
      'Your first three months from the original start of this arrangement are an initial review period. We will discuss your training, performance, conduct and attendance at confirmed shifts. If more time is needed, we will explain why before it expires, set objectives and confirm the extension and its end date in writing. The total review period will not exceed six months.',
      'Reissuing this agreement does not restart a completed review period. Your statutory rights apply during the review. Either party may end the framework under clause 13.',
    ],
  },
  {
    title: 'Ending this agreement',
    subs: [
      'Either party may end this casual framework by giving written notice under clause 22.3. For this framework there is no contractual minimum notice period and notice takes effect on receipt, subject to any longer individual or statutory entitlement. Where you are legally an employee with at least one month’s continuous employment, your statutory minimum notice to us is one week. Our statutory minimum notice to you is one week from one month’s service up to two years, then one week for each full year up to a maximum of 12 weeks.',
      'Ending the framework ends future offers. Confirmed shifts remain agreed unless you and a manager agree to release or change them or we cancel them under clause 5. We will confirm in writing what happens to outstanding shifts. A period without shifts does not, by itself, end the framework.',
      'We may end this agreement and outstanding assignments without notice where gross misconduct justifies it in law, following a fair process. Pay for work already done and accrued statutory entitlements remains due. Examples can include theft, violence, deliberate falsification of time records, serious licensing or safety breaches and deliberate misuse of confidential information or keys. We may withdraw access immediately to protect people or the premises while we investigate. Right-to-work issues are addressed separately under clause 19.',
      'On leaving, return our property under clause 20 and any keyholder agreement. We pay all sums due, including wages, applicable notice pay and the holiday balance under clause 8, subject only to lawful deductions. We will not withhold undisputed final pay while awaiting the return of property.',
    ],
  },
  {
    title: 'Training',
    subs: [
      'We will give you the training your role needs. You must complete the compulsory training listed in Schedule 1, and any other training we reasonably require for your duties. All required training is paid working time and at our cost. Training is rota’d as a paid shift. If you do required training online away from the pub, tell the duty manager how long it took and we pay it. There is no compulsory training you must pay for. Any optional course and payment for it must be agreed in advance.',
      'Training may cover licensing, age checks, food hygiene, allergens, hazardous substances, fire and other safety procedures, data protection, cash handling, customer service and managing conflict. Until training is complete we may restrict duties where safety, licensing or the role requires it.',
    ],
  },
  {
    title: 'Benefits, clothing and pension',
    subs: [
      'Benefits are those expressly stated in this agreement. There is no contractual entitlement to meals or a staff discount. We may supply branded T-shirts at our discretion. Company clothing remains our property. We supply required protective equipment free and ensure any required workwear costs are dealt with in line with minimum wage law.',
      'We assess workplace pension eligibility each payday and enrol you when required. We will give you the applicable scheme and contribution details in writing. Ask a manager for a copy or for information about your right to opt in or join.',
    ],
  },
  {
    title: 'Tips and staff drinks',
    subs: [
      'We do not add a service charge or take card tips. We ask staff to decline tips. If a customer gives you a cash tip directly, you keep it. We do not collect, pool or allocate those tips. Because individual cash tips stay with the recipient and we do not receive them or influence their allocation, we are not required to have a written allocation policy on these arrangements. You are responsible for telling HMRC about direct tips. We will explain any change in arrangements and meet the applicable tipping requirements.',
      'You may accept a drink a customer voluntarily buys for you, for consumption off duty only. There is no cash alternative. Alcohol is available only to staff aged 18 or over, subject to licensing and responsible service. Management may restrict the arrangement for safety, licensing, conduct or welfare reasons.',
    ],
  },
  {
    title: 'Conduct, other work and company policies',
    subs: [
      'The staff handbook sets out the rules for working at The Anchor. These cover licensing and age verification, alcohol and drugs, food hygiene and allergens, fire and workplace safety, cash and tills, theft and fraud, keys and alarms, attendance and timekeeping, dress, phones, social media, privacy and CCTV. They also cover equality, harassment, whistleblowing, violence, customer conduct and incident reporting. Billy Summers can give you a copy and help you find a particular procedure. You must follow lawful and reasonable rules relevant to your role. We will tell you about changes. The handbook is non-contractual.',
      'You may work for other businesses, including nearby pubs. You do not need our permission. Tell a manager promptly if there is a specific clash with a shift you have accepted, a working-time or safety concern, or an actual conflict between duties. For example, tell us if two venues ask you to handle the same private-hire enquiry. We will discuss how to manage the particular issue. We will not withdraw shifts or penalise you for working elsewhere.',
      'Treat colleagues and customers with dignity. Report harassment, discrimination, threats or violence, including conduct by customers or suppliers, to the duty manager or a contact in clause 21. You may step away and seek help where you feel unsafe. We will take reports seriously, act to protect people at work and take all reasonable steps to prevent sexual harassment and harassment by third parties. Nobody will lose shifts or suffer retaliation for raising a genuine concern or supporting someone who does.',
    ],
  },
  {
    title: 'Confidential information and protected disclosures',
    subs: [
      'Use confidential information you obtain through your work only for authorised duties. Examples include non-public booking enquiries and customer contact details, negotiated supplier terms, private-hire quotations, costings, unpublished event budgets, confidential training materials, staff records and security credentials. Do not photograph, download, forward or use these for another business or for personal purposes. Report suspected loss or unauthorised access promptly to the duty manager. Return company records and follow our instructions for securely removing any copies, subject to clause 18.2. This duty continues while the information remains confidential. You remain free to use your general skills and experience and information lawfully in the public domain.',
      'You may report or discuss harassment, discrimination or our response, make a protected disclosure, report suspected crime, contact a regulator, seek confidential legal, medical or professional advice, speak to a trade union or workplace representative, exercise a statutory right or make a disclosure required by law. This includes legally protected discussions about pay. You do not need our permission to do any of these things.',
      'Our ideas are confidential. This includes our recipes, dish and drink specs, menus before we publish them, prices and margins, event and quiz formats, promotions, supplier terms, booking and customer lists, and plans for the business. Do not use or share them for any other pub, bar or venue, during your work with us or afterwards.',
      'Anything you create for us in your work (recipes, specs, event ideas, designs, photos, written material) belongs to Orange Jelly Limited. You give us all rights in it.',
      'While you work with us, and for six months afterwards, do not use our information to win or redirect a booking, private hire or event enquiry that came to us. If you also work at another pub, tell a manager so we can plan working time and avoid conflicts, such as two venues handling the same enquiry. This is information only: it will never affect your shifts or treatment. Nothing in clauses 18.3 to 18.5 limits clause 18.2.',
    ],
  },
  {
    title: 'Right to work',
    subs: [
      'You must have the legal right to do the work offered in the UK. Give us the information needed for lawful checks before you start and for any required follow-up check. Tell a manager promptly if your permission or any restriction on your hours or duties changes.',
      'If a check raises a concern, we will discuss it with you, give you a reasonable opportunity to provide evidence and use the Home Office checking service where appropriate, including for pending applications. A document expiring does not by itself establish that you have lost permission. We cannot provide work which you have no legal right to perform.',
    ],
  },
  {
    title: 'Company property and deductions',
    subs: [
      'Uniform, equipment, keys, fobs and access cards we provide belong to Orange Jelly Limited. Take reasonable care of them and return them on request and when your engagement ends. Only a keyholder appointed under our separate keyholder agreement may hold keys or codes for unsupervised access. That agreement sets out the issue, security, reporting and return arrangements. Live codes must never appear in the key register or your agreement.',
      'We will make deductions required by law. We may recover accidental overpayments of wages or expenses. We will explain the calculation, correct our records and discuss reasonable instalments where appropriate.',
      'You authorise deductions from wages for company property you fail to return without reasonable excuse after a reasonable opportunity to do so, deliberate or negligent damage, and identifiable cash shortages or stock losses arising from your dishonesty, negligence or breach of an agreed duty. We must establish responsibility and actual reasonable net loss, allowing for fair wear and tear, avoided costs, recoverable VAT and insurance or other recoveries. We will investigate, provide written particulars and evidence, and give you a reasonable opportunity to respond before deciding. Sharing a till does not establish individual responsibility. Keys and access items are covered by clause 20.5.',
      'Cash shortages and stock deficiencies: deductions on any ordinary payday will not exceed 10% of gross wages that day, and the first deduction will be made within 12 months of the date we found the loss, or ought reasonably to have found it if earlier. This 10% limit does not apply to your final pay. We will comply with minimum-wage rules, itemise deductions on the payslip and never recover the same loss twice.',
      'Keys and access items: if a key, fob or access item issued to you is lost, or is not returned when asked or when you leave, you must pay us our actual, reasonable cost of replacing it. Where it is reasonably needed to keep the premises secure, this includes changing the affected locks and cutting new keys for the team. We will show you the invoices. You do not pay if the loss was not your fault and you reported it straight away, if the item had reached the end of its working life, or if we refused to take it back when you offered it.',
      'By signing this agreement you agree that we may deduct any sum due under clauses 20.3 to 20.5 from your wages, including your final pay. Before deducting we will give you the calculation and evidence, give you at least seven days to respond, and let you appeal under clause 20.7. Where a deduction cannot lawfully be made from wages, we may require repayment by another reasonable method, within the same legal limits.',
      'For a proposed deduction under clauses 20.3 to 20.5, we will give you the calculation, evidence and proposed payday in writing at least seven calendar days beforehand. You may challenge liability, the amount or the process through clause 21 within the notice period (or later where reasonable). You may appeal within seven calendar days of receiving our written decision, or later where reasonable. If you challenge the charge, we will pause deductions until the appeal period expires or your appeal is decided, give written reasons and arrange a different appeal decision-maker where practicable. We will provide a corrected calculation and refund any excess recovered.',
    ],
  },
  {
    title: 'Grievances, disciplinary matters and appeals',
    subs: [
      'To raise a formal grievance, write to Billy Summers at <a href="mailto:billy@orangejelly.co.uk">billy@orangejelly.co.uk</a>, setting out what happened. If it concerns Billy, contact Peter Pitcher at <a href="mailto:peter@orangejelly.co.uk">peter@orangejelly.co.uk</a>. If it concerns Peter, contact Billy. If both are involved, tell either in writing that you need an independent contact and we will arrange one. You can raise urgent safety or safeguarding concerns immediately.',
      'Our disciplinary and grievance procedures are in the handbook. We will investigate fairly, explain the issue, give you an opportunity to respond at a hearing and confirm the outcome in writing. You may be accompanied at a qualifying disciplinary or grievance hearing, including an appeal, by a fellow worker or a trade union representative or official. We will consider reasonable adjustments.',
      'To appeal a disciplinary or grievance decision, write to Peter, explain why you disagree and follow the timescale in the decision letter. If he made the decision or is involved in the matter, we will arrange for another appropriate person to hear the appeal impartially.',
    ],
  },
  {
    title: 'General',
    subs: [
      'This agreement and its schedules record the terms of this arrangement, together with any keyholder agreement you sign. From the effective date this agreement replaces any earlier agreement between us about this work, without affecting accrued rights. Existing rights, accrued entitlements and any period of statutory continuity are preserved. Changes to agreed contractual terms require agreement and will be recorded in writing. Where a written particular changes, we will confirm the change within one month of the change, or sooner if the law requires it.',
      'We handle your personal information under applicable UK data protection law. The staff privacy notice explains our use of payroll, rota, CCTV, access and other employment records, who can see them, retention and your rights. Ask Billy for a copy or to raise a data protection concern. Acknowledging receipt of the notice does not give blanket consent to monitoring.',
      'Give formal written notices to Billy or Peter at the email addresses in clause 21 or deliver them to the duty manager at The Anchor. We may give notices to you in person, by post or at your current email address. Electronic signatures are accepted. Duties concerning confidentiality, property return and any lawful repayment continue as applicable after the agreement ends.',
      'The law of England and Wales governs this agreement. Its courts have jurisdiction, and you retain the right to bring claims before an Employment Tribunal or other competent statutory body. Your statutory rights prevail. If a term is unenforceable, the other terms continue. No third party may enforce this agreement.',
    ],
  },
]

/** A run of one clause's sub-clauses on a sheet. `from` and `to` index into the clause's subs. */
interface ClauseSlice {
  clause: number // 1-based clause number
  from?: number
  to?: number
}

/**
 * Which clauses (or parts of a long clause) sit on which sheet. The sheets are a fixed A4 height,
 * so a clause that does not fit is split across two sheets rather than overflowing. Adjust here
 * if the wording grows, then render the agreement and check that no sheet overflows.
 */
const CLAUSE_SHEETS: ClauseSlice[][] = [
  [{ clause: 1 }, { clause: 2 }, { clause: 3 }, { clause: 4 }],
  [{ clause: 5 }, { clause: 6 }, { clause: 7 }],
  [{ clause: 8 }, { clause: 9 }, { clause: 10 }],
  [{ clause: 11 }, { clause: 12 }, { clause: 13 }, { clause: 14 }, { clause: 15 }],
  [{ clause: 16 }, { clause: 17 }, { clause: 18 }, { clause: 19 }],
  [{ clause: 20 }, { clause: 21 }, { clause: 22 }],
]

function renderClauseSheet(slices: ClauseSlice[]): string {
  const first = slices[0].clause
  const items = slices
    .map((slice) => {
      const clause = CLAUSES[slice.clause - 1]
      const from = slice.from ?? 0
      const to = slice.to ?? clause.subs.length
      const heading = from > 0 ? `${clause.title} (continued)` : clause.title
      const subStyle = from > 0 ? ` style="counter-reset:l2 ${from};"` : ''
      const subs = clause.subs
        .slice(from, to)
        .map((text) => `                <li>${text}</li>`)
        .join('\n')
      return `
            <li>
              <h2 class="clause-h">${heading}</h2>
              <ol class="sub"${subStyle}>
${subs}
              </ol>
            </li>`
    })
    .join('\n')
  return `
          <ol class="contract" style="counter-reset:l1 ${first - 1};">
${items}

          </ol>`
}

const PAGE_COVER = (F: AgreementFields, logo: string): string =>
  sheet(F, logo, {
    label: 'Page 1: cover',
    fullFooter: true,
    body: `
          <p class="cover-kicker">Worker contract &amp; written statement of particulars</p>
          <h1 class="cover-title">Zero-hours casual<br>worker agreement</h1>
          <p class="cover-script">Welcome to the team</p>

          <div class="meta">
            <div class="meta-cell">
              <p class="meta-label">Dated</p>
              <p class="meta-value">${F.agreementDate}</p>
            </div>
            <div class="meta-cell">
              <p class="meta-label">Reference</p>
              <p class="meta-value">ANC/CWA/${F.year}/${F.initials}</p>
            </div>
            <div class="meta-cell">
              <p class="meta-label">Type</p>
              <p class="meta-value">Zero-hours worker contract</p>
            </div>
          </div>

          <p class="lead">This agreement sets out the terms on which you may be offered, and may accept, shifts at The Anchor. It is intended to be a <b>worker contract, not a contract of employment</b>. It does not guarantee any work or any minimum number of hours. Together with its schedules it forms your written statement of particulars. Nothing in it removes any right you have by law. Please read it in full before you sign.</p>

          <p class="section-label">Parties</p>
          <div class="party">
            <span class="party-no">(1)</span>
            <p class="party-body"><span class="role">The Employer</span><b>Orange Jelly Limited</b> trading as <b>The Anchor</b> (company number 10537179), registered in England and Wales, registered office c/o Asml Tax &amp; Accounting Ltd, College House, 17 King Edwards Road, Ruislip, Middlesex HA4 7AE, trading address The Anchor, Horton Road, Stanwell Moor Village, Surrey TW19 6AQ (<b>&ldquo;we&rdquo;</b>, <b>&ldquo;us&rdquo;</b>, <b>&ldquo;our&rdquo;</b>).</p>
          </div>
          <div class="party">
            <span class="party-no">(2)</span>
            <p class="party-body"><span class="role">The Worker</span><b>${F.workerName}</b>, of ${F.workerAddress} (<b>&ldquo;you&rdquo;</b>, <b>&ldquo;your&rdquo;</b>).</p>
          </div>
          <p class="lead">Together, these particulars and clauses 1 to 22 set out the terms on which we offer and you accept shifts.</p>`,
  })

const PAGE_SIGNATURES = (F: AgreementFields, logo: string): string =>
  sheet(F, logo, {
    label: 'Signatures',
    fullFooter: true,
    body: `
          <p class="section-label">Agreement and signatures</p>
          <p class="sign-intro">By signing, we agree to these terms and the completed Schedule 1 from the effective date shown, ${F.agreementDate}. Schedule 2 applies where relevant. Please keep a copy with your individual particulars. A keyholder appointment needs its own separate signature.</p>

          <div class="sign-grid">
            <div class="sign-card">
              <p class="sign-card-h">Signed for and on behalf of Orange Jelly Limited (t/a The Anchor)</p>
              <p class="sign-card-sub">Manager issuing this agreement: ${F.managerName} (${F.managerEmail})</p>
              <div class="sign-line"><div class="sign-rule"></div><p class="sign-cap">Signature</p></div>
              <div class="sign-two">
                <div class="sign-line"><div class="sign-rule"></div><p class="sign-cap">Name</p></div>
                <div class="sign-line"><div class="sign-rule"></div><p class="sign-cap">Position</p></div>
              </div>
              <div class="sign-line" style="margin-bottom:0;"><div class="sign-rule"></div><p class="sign-cap">Date</p></div>
            </div>

            <div class="sign-card">
              <p class="sign-card-h">Signed by the Worker</p>
              <p class="sign-card-sub">${F.workerName}</p>
              <div class="sign-line"><div class="sign-rule"></div><p class="sign-cap">Signature</p></div>
              <div class="sign-two">
                <div class="sign-line"><div class="sign-rule"></div><p class="sign-cap">Name</p></div>
                <div class="sign-line" style="visibility:hidden;"><div class="sign-rule"></div><p class="sign-cap">&nbsp;</p></div>
              </div>
              <div class="sign-line" style="margin-bottom:0;"><div class="sign-rule"></div><p class="sign-cap">Date</p></div>
            </div>
          </div>

          <div class="note">
            If you are 16 or 17, Schedule 2 applies and a parent or guardian also signs the acknowledgement in it. Keep a signed copy for your records.
          </div>`,
  })

/** Ballot-box characters, written as entities so the template stays plain ASCII-safe. */
const tick = (on: boolean): string => (on ? '&#9746;' : '&#9744;')

const PAGE_SCHEDULE_1A = (F: AgreementFields, logo: string): string =>
  sheet(F, logo, {
    label: 'Schedule 1: your individual particulars',
    kind: 'Schedule 1: Individual particulars',
    body: `
          <p class="sched-kicker">Schedule 1</p>
          <h2 class="sched-title">Your individual particulars</h2>
          <p class="sched-lead">These particulars form part of your written statement of particulars. Dates are given in day, month, year order.</p>

          <table class="ptable">
            <tbody>
              <tr><th>Agreement reference</th><td>ANC/CWA/${F.year}/${F.initials}</td></tr>
              <tr><th>Worker's full name</th><td>${F.workerName}</td></tr>
              <tr><th>Home address and postcode</th><td>${F.workerAddress}</td></tr>
              <tr><th>Email for written notices</th><td>${F.workerEmail}</td></tr>
              <tr><th>Date of birth / pay category</th><td>Date of birth: ${F.dobLine}<br>Pay category or apprentice status: ${F.nmwBand}</td></tr>
              <tr><th>Role and main duties</th><td>${F.jobTitle}</td></tr>
              <tr><th>Agreement effective date</th><td>${F.agreementDate}</td></tr>
              <tr><th>Original start date</th><td>${F.startDate}</td></tr>
              <tr><th>Continuous employment from</th><td>Not applicable</td></tr>
              <tr><th>Base hourly pay</th><td>${F.hourlyRate} per hour, before any holiday pay</td></tr>
              <tr><th>Normal workplace</th><td>The Anchor, Horton Road, Stanwell Moor Village, Surrey TW19 6AQ</td></tr>
              <tr><th>Issuing manager</th><td>Name: ${F.managerName}<br>Contact email: ${F.managerEmail}</td></tr>
            </tbody>
          </table>`,
  })

const PAGE_SCHEDULE_1B = (F: AgreementFields, logo: string, data: WorkerAgreementData): string =>
  sheet(F, logo, {
    label: 'Schedule 1: pay, training and documents',
    kind: 'Schedule 1: Pay, training and documents',
    body: `
          <p class="sched-kicker">Schedule 1 (continued)</p>
          <h2 class="sched-title">Pay, training and documents</h2>
          <p class="sched-lead">The entries below apply to the person named on the first page of this schedule.</p>

          <table class="ptable">
            <tbody>
              <tr><th>Holiday method</th><td>${tick(true)} Clause 8.2, qualifying irregular-hours or part-year worker<br>${tick(false)} Clause 8.3, paid when holiday is taken</td></tr>
              <tr><th>Hours and pay cycle</th><td>Zero guaranteed hours. Pay period runs from the 25th to the 24th. Payday is the last weekday of the month, brought forward if it is a bank holiday. See clauses 3, 4 and 7.</td></tr>
              <tr><th>Compulsory training (paid, at our cost)</th><td>All roles: induction, workplace and fire safety, dignity at work, incident reporting, data protection. Training we may also require for your duties: licensing and age checks, food hygiene and allergens, cash and tills, cleaning and hazardous substances, keyholder training. Training you must pay for: none.</td></tr>
              <tr><th>Workplace pension</th><td>Hive. Ask Peter Pitcher for scheme details and how to opt in or join.</td></tr>
              <tr><th>Individually agreed terms</th><td>None</td></tr>
              <tr><th>Young-worker schedule</th><td>${tick(data.includeYoungWorkerSchedule)} Applies and enclosed &nbsp;&nbsp; ${tick(!data.includeYoungWorkerSchedule)} Not applicable</td></tr>
              <tr><th>Keyholder appointment</th><td>${tick(!data.isKeyholder)} Not appointed<br>${tick(data.isKeyholder)} Appointed under a separate keyholder agreement</td></tr>
            </tbody>
          </table>

          <p class="section-label" style="margin-top:5mm;">Your documents and contacts</p>
          <p class="sched-lead">We provide the handbook and staff privacy notice with this agreement or give you access to them on day one. Ask Billy Summers for a paper or electronic copy at any time. For the duty manager call 01753 682707. Contact Billy at <a href="mailto:billy@orangejelly.co.uk">billy@orangejelly.co.uk</a> or Peter Pitcher at <a href="mailto:peter@orangejelly.co.uk">peter@orangejelly.co.uk</a>.</p>

          <p class="section-label" style="margin-top:5mm;">New or replacement agreement</p>
          <p class="sched-lead">For a replacement, record the title, date and reference of the earlier agreement being updated below. Prior service, accrued rights, existing agreed pay and the treatment of confirmed shifts are protected by clauses 5, 13 and 22.</p>
          <table class="ptable">
            <tbody>
              <tr><th>Earlier agreement or &ldquo;New starter&rdquo;</th><td>New starter</td></tr>
            </tbody>
          </table>`,
  })

const PAGE_SCHEDULE_2 = (F: AgreementFields, logo: string): string =>
  sheet(F, logo, {
    label: 'Schedule 2: young worker',
    kind: 'Schedule 2: Young Worker Schedule',
    body: `
          <p class="sched-kicker">Schedule 2: applies only where the worker is 16 or 17</p>
          <h2 class="sched-title">Young Worker Schedule</h2>
          <p class="sched-lead">This schedule applies automatically to any worker aged 16 or 17 and overrides the adult break and working-time rules where it is more protective.</p>

          <ol class="contract" style="margin-top:4mm;">
            <li>
              <h2 class="clause-h">Rest, hours and night work</h2>
              <ol class="sub">
                <li>You must not work more than 8 hours a day or 40 hours a week. These limits cannot be averaged and you cannot opt out of them.</li>
                <li>A 30-minute rest break must be taken when working more than four and a half hours.</li>
                <li>You are entitled to 12 hours’ rest between working days and 48 hours’ rest each week.</li>
                <li>You must never work between midnight and 4am. You may work between 10pm and midnight, or between 4am and 6am, only if all of these apply: the work is needed to keep the service running or to meet a sudden rise in demand, no adult worker is available to do it, and it will not harm your education or training. If so, an adult will supervise you where that is needed for your protection, and you will get an equal period of rest to make up for it.</li>
              </ol>
            </li>
            <li>
              <h2 class="clause-h">Duties, supervision and safety</h2>
              <ol class="sub">
                <li>Certain duties are prohibited or restricted for under-18s. We will carry out and act on appropriate risk assessments, provide suitable supervision, and ensure safe use of equipment.</li>
                <li>Before engaging a 16-year-old, we will confirm they are above compulsory school-leaving age. Anyone below school-leaving age may require a separate child-employment process and local authority approval.</li>
              </ol>
            </li>
            <li>
              <h2 class="clause-h">Alcohol</h2>
              <ol class="sub">
                <li>You may serve alcohol only in circumstances permitted by licensing law and with the approval or supervision of an appropriate adult.</li>
                <li>Any staff-drink arrangement involving alcohol is not available to anyone under 18.</li>
              </ol>
            </li>
          </ol>

          <p class="section-label" style="margin-top:6mm;">Parent or guardian acknowledgement (16 or 17 only)</p>
          <p class="sign-intro">I confirm I have read this schedule and the agreement.</p>
          <div class="sign-two">
            <div class="sign-line" style="margin-bottom:0;"><div class="sign-rule"></div><p class="sign-cap">Parent / guardian name</p></div>
            <div class="sign-two">
              <div class="sign-line" style="margin-bottom:0;"><div class="sign-rule"></div><p class="sign-cap">Signature</p></div>
              <div class="sign-line" style="margin-bottom:0;"><div class="sign-rule"></div><p class="sign-cap">Date</p></div>
            </div>
          </div>`,
  })

/**
 * Render the full zero-hours casual worker agreement as print-ready A4 HTML: the cover, clauses 1
 * to 22, the signature page and Schedule 1 (two sheets) always, then Schedule 2 (Young Worker
 * Schedule) only for workers under 18. Page numbers and the total adjust automatically.
 */
export function generateWorkerAgreementHTML(data: WorkerAgreementData): string {
  const logo = data.logoUrl
  const F: AgreementFields = {
    year: esc(data.year),
    initials: field(data.initials),
    agreementDate: field(data.agreementDate),
    workerName: field(data.workerName),
    workerAddress: field(data.workerAddress),
    workerEmail: field(data.workerEmail),
    dobLine: field(data.dobLine),
    jobTitle: field(data.jobTitle),
    startDate: field(data.startDate),
    hourlyRate: field(data.hourlyRate),
    nmwBand: field(data.nmwBand),
    youngWorker: esc(data.youngWorker),
    managerName: field(data.managerName),
    managerEmail: esc(data.managerEmail),
  }

  const pages: string[] = [
    PAGE_COVER(F, logo),
    ...CLAUSE_SHEETS.map((slices, i) =>
      sheet(F, logo, { label: `Clauses, sheet ${i + 1}`, body: renderClauseSheet(slices) })
    ),
    PAGE_SIGNATURES(F, logo),
    PAGE_SCHEDULE_1A(F, logo),
    PAGE_SCHEDULE_1B(F, logo, data),
  ]
  if (data.includeYoungWorkerSchedule) {
    pages.push(PAGE_SCHEDULE_2(F, logo))
  }

  const total = pages.length
  const sheets = pages.map((page, i) => numberSheet(page, i + 1, total)).join('\n')

  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zero-hours casual worker agreement</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=Outfit:wght@300;400;500;600;700;800&family=Clicker+Script&display=swap" rel="stylesheet">
<style>${STYLE}</style>
</head>
<body>
<div class="stage">
${sheets}
</div>
</body>
</html>`
}
