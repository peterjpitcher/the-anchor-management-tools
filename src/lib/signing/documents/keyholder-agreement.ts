import { STAFF } from '@/lib/brand/palette'
import { signatureSlot } from '../signature-slots'
import type { SigningPartyRole } from '../types'

/**
 * The keyholder agreement as print-ready A4 HTML, with its two signature slots in place.
 *
 * Wording: tasks/spec-2026-12-11-keyholder-agreement.md. The document stands on its own: it
 * refers to no clause number in the staff agreement, because staff may be on an older version
 * of it. This file is pure (no database, no browser), so the document can be tested and
 * rendered from fixture data. The loader that reads the employee record is in
 * keyholder-agreement-source.ts.
 *
 * The look follows the worker agreement (src/lib/worker-agreement-template.ts): the same sheet,
 * header, footer and signature cards. Only the rules this document uses are copied.
 */

export const KEYHOLDER_SLOT_COMPANY = 'keyholder:company'
export const KEYHOLDER_SLOT_WORKER = 'keyholder:worker'

/** Which party fills which slot. */
export const KEYHOLDER_SLOTS: Record<string, SigningPartyRole> = {
  [KEYHOLDER_SLOT_COMPANY]: 'company',
  [KEYHOLDER_SLOT_WORKER]: 'worker',
}

export const KEYHOLDER_AGREEMENT_TITLE = 'Keyholder agreement'

/**
 * Same as the worker agreement: the design owns the A4 page geometry, so it is printed at CSS
 * page size with zero margins.
 */
export const KEYHOLDER_AGREEMENT_PDF_OPTIONS = {
  format: 'A4',
  printBackground: true,
  preferCSSPageSize: true,
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
} as const

export interface KeyholderAgreementData {
  /** Agreement year, for the reference ANC/KHA/{year}/{initials}. */
  year: string
  /** The keyholder's initials, for the reference. */
  initials: string
  /** The date the agreement is made, already formatted for reading. */
  agreementDate: string
  workerName: string
  workerAddress: string
  /** The manager who sends it, who signs for the business. */
  managerName: string
  logoUrl: string
}

function esc(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const STYLE = `
  :root{
    --paper:${STAFF.surface};
    --ink:${STAFF.textStrong};
    --ink-soft:${STAFF.text};
    --ink-mute:${STAFF.textMuted};
    --rule:${STAFF.borderStrong};
    --font-display:'DM Serif Display', Georgia, serif;
    --font-body:'Outfit', system-ui, -apple-system, sans-serif;
  }
  *{ box-sizing:border-box; }
  html,body{ margin:0; padding:0; }
  body{ background:${STAFF.text}; font-family:var(--font-body); color:var(--ink); -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .stage{ display:flex; flex-direction:column; align-items:center; gap:10mm; padding:22px 0 70px; }

  .sheet{ width:210mm; height:297mm; background:var(--paper); padding:11mm 12mm; position:relative; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 16px 46px rgba(0,0,0,.42); }
  .sheet::after{ content:""; position:absolute; inset:5mm; border:1px solid var(--ink); pointer-events:none; z-index:1; }
  .sheet-inner{ position:relative; z-index:2; display:flex; flex-direction:column; height:100%; }

  .run-head{ display:flex; align-items:flex-end; justify-content:space-between; gap:8mm; padding-bottom:2.2mm; border-bottom:1px solid var(--ink); }
  .run-head-logo{ height:8mm; width:auto; display:block; }
  .run-head-meta{ text-align:right; line-height:1.3; }
  .doc-kind{ display:block; font-family:var(--font-display); font-size:13px; color:var(--ink); line-height:1.05; letter-spacing:-.01em; }
  .doc-ref{ display:block; font-size:8.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-mute); margin-top:1.2mm; }
  .doc-ref b{ color:var(--ink-soft); font-weight:600; }

  .body{ flex:1 1 auto; padding-top:3.6mm; min-height:0; }

  .cover-kicker{ font-weight:600; font-size:9px; letter-spacing:.22em; text-transform:uppercase; color:var(--ink-mute); margin:0 0 2.2mm; }
  .cover-title{ font-family:var(--font-display); font-weight:400; font-size:34px; line-height:1.03; color:var(--ink); letter-spacing:-.02em; margin:0 0 4mm; }
  .section-label{ font-weight:700; font-size:10px; letter-spacing:.2em; text-transform:uppercase; color:var(--ink); margin:0 0 2.6mm; padding-bottom:1.4mm; border-bottom:1px solid var(--rule); }
  .lead{ font-size:11.5px; line-height:1.5; color:var(--ink-soft); margin:0 0 3.6mm; }
  .lead b{ color:var(--ink); font-weight:600; }
  .party{ display:flex; gap:5mm; margin:0 0 3mm; }
  .party-no{ font-family:var(--font-display); font-size:17px; line-height:1.1; color:var(--ink); flex-shrink:0; width:8mm; }
  .party-body{ font-size:11.5px; line-height:1.45; color:var(--ink-soft); margin:0; }
  .party-body b{ color:var(--ink); font-weight:600; }
  .party-body .role{ display:block; font-size:10px; letter-spacing:.14em; text-transform:uppercase; color:var(--ink-mute); font-weight:600; margin-bottom:1mm; }

  ol.contract{ list-style:none; margin:0; padding:0; counter-reset:l1; }
  ol.contract > li{ counter-increment:l1; margin:0 0 3.4mm; }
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
  .clause-p{ padding-left:8.5mm; font-size:10.9px; line-height:1.4; color:var(--ink-soft); margin:1mm 0 0; }

  .sign-intro{ font-size:12px; line-height:1.5; color:var(--ink-soft); margin:0 0 5mm; }
  .sign-grid{ display:grid; grid-template-columns:1fr 1fr; gap:6mm; margin:0 0 5mm; }
  .sign-card{ border:1px solid var(--ink); padding:4.6mm 4.8mm 3.6mm; }
  .sign-card-h{ font-weight:700; font-size:9.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--ink); margin:0 0 1.4mm; line-height:1.35; }
  .sign-card-sub{ font-size:10.5px; color:var(--ink-mute); line-height:1.4; margin:0 0 5mm; min-height:7mm; }

  .run-foot{ margin-top:auto; padding-top:2.4mm; border-top:1px solid var(--ink); display:flex; align-items:center; justify-content:space-between; gap:6mm; }
  .foot-reg{ font-size:8.5px; line-height:1.4; color:var(--ink-mute); max-width:130mm; margin:0; }
  .foot-reg b{ color:var(--ink-soft); font-weight:600; }
  .foot-page{ font-size:9px; letter-spacing:.06em; color:var(--ink-soft); white-space:nowrap; }
  .foot-page b{ color:var(--ink); font-weight:600; }

  @media print{
    @page{ size:A4 portrait; margin:0; }
    body{ background:${STAFF.surface}; }
    .stage{ display:block; padding:0; gap:0; }
    .sheet{ box-shadow:none; break-after:page; }
    .sheet:last-child{ break-after:auto; }
  }
`

function sheet(F: { ref: string; logo: string }, body: string, pageNo: number, total: number): string {
  return `
<section class="sheet" data-screen-label="Page ${pageNo}">
  <div class="sheet-inner">
    <header class="run-head">
      <img class="run-head-logo" src="${F.logo}" alt="The Anchor">
      <div class="run-head-meta">
        <span class="doc-kind">${KEYHOLDER_AGREEMENT_TITLE}</span>
        <span class="doc-ref">Ref <b>${F.ref}</b></span>
      </div>
    </header>
    <div class="body">
${body}
    </div>
    <footer class="run-foot">
      <p class="foot-reg"><b>Orange Jelly Limited</b> trading as The Anchor &middot; The Anchor, Horton Road, Stanwell Moor Village, Surrey, TW19 6AQ &middot; Registered in England &amp; Wales no. 10537179 &middot; 01753 682707</p>
      <span class="foot-page">Page <b>${pageNo}</b> of <b>${total}</b></span>
    </footer>
  </div>
</section>`
}

/** The clause list for one sheet. `before` is how many clauses come on earlier sheets. */
function clauses(before: number, items: string[]): string {
  return `<ol class="contract"${before > 0 ? ` style="counter-reset:l1 ${before};"` : ''}>${items.join('\n')}</ol>`
}

function clause(heading: string, inner: string): string {
  return `<li><h2 class="clause-h">${heading}</h2>${inner}</li>`
}

function subs(items: string[]): string {
  return `<ol class="sub">${items.map((item) => `<li>${item}</li>`).join('')}</ol>`
}

const CLAUSE_1 = clause(
  'Becoming a keyholder',
  subs([
    'You are a keyholder from the date this agreement is signed by both of us. We may withdraw that at any time by telling you, in person or in writing. Being a keyholder does not guarantee any shifts.',
    'You can be a keyholder only if you are 18 or over, have the right to work in the UK, have completed our keyholder training, and have signed this agreement.',
    'Time you spend opening, locking up, on alarm duties and on call-outs is paid working time under your staff agreement.',
  ])
)

const CLAUSE_2 = clause(
  'What you may do',
  subs([
    'Use your keys and codes to open up, lock up and secure The Anchor for shifts we have given you or asked you to cover, following the opening and closing procedure we give you.',
    'Do not use them for any other purpose or at any other time unless a manager has asked you to.',
    'When you open up for other people, stay on the premises until a manager or another keyholder takes over, and only let people in for the activity we have agreed.',
  ])
)

const CLAUSE_3 = clause(
  'Looking after keys, fobs, cards and codes',
  subs([
    'Keep them with you or locked away. Do not leave them in a vehicle, a bag left unattended, or anywhere another person can use them.',
    'Never copy a key, photograph a key or code, lend an item, or let anyone else use your items or your alarm code. This includes other staff, friends and family, and customers.',
    "Do not put The Anchor's name or address on a key ring or a fob. Keep your alarm code in your head or somewhere secure.",
    'Check, every time you lock up, that every door and window is secure and the alarm is set as the procedure says.',
    'We may change codes and locks at any time. You must keep to the new arrangement.',
  ])
)

const CLAUSE_4 = clause(
  'If something goes wrong',
  subs([
    'If you lose an item, it is stolen, or you think someone else has your code, call Billy Summers on 07956 315214, Peter Pitcher on 07990 587315 or the duty manager on 01753 682707 <b>straight away</b>, whatever the time. If a crime may have happened, report it to the police too.',
    'If you find the building open, damaged or the alarm triggered when you arrive, do not go in alone. Call a manager and, if you think it is a break-in, the police.',
    'Tell us about it in writing within 24 hours of the call, saying what happened.',
  ])
)

const CLAUSE_5 = clause(
  'Key register',
  subs([
    'We record every item you are given in the key register. You sign the register for each item when you receive it and when you hand it back, and you can have a copy of your entry.',
    'The register holds your name, the items, key register references and dates. We keep it for security, insurance and to run this agreement, and it is covered by our privacy notice.',
  ])
)

const CLAUSE_6 = clause(
  'Handing keys back',
  `<p class="clause-p" style="margin-top:0;">You must hand back every item, and every copy if one exists, to a manager in person:</p>
<ol class="sub2">
<li><b>when your staff agreement ends</b>, for any reason: on or before your last shift and no later than 2 working days after it ends;</li>
<li><b>on request</b>: within 24 hours of a manager asking, or straight away if you are asked at the end of a shift, are suspended or are being investigated;</li>
<li><b>when your role changes</b>: within 2 working days of your keyholder role being withdrawn, your job title changing, or your moving to work that does not need the item; and</li>
<li><b>if you stop working for us in practice</b>: if you have not worked a shift for 12 weeks, within 2 working days of us asking.</li>
</ol>
<p class="clause-p">A manager must check the items against the register and sign your entry before the handing back is complete. Posting items, leaving them at the premises, or giving them to someone else does not count unless a manager agreed it in writing first. If you try to hand items back and we cannot or will not take them, keep a record of the attempt, and you are not responsible for what happens to the items after that.</p>`
)

const CLAUSE_7 = clause(
  'Lost or unreturned items',
  subs([
    "If you do not hand back an item on time, or you lose one, we may: (a) treat it as a conduct matter; (b) change the affected locks or codes if we reasonably judge that The Anchor's security is at risk; (c) ask the police to help recover the item if we think it is being kept or used without authority; and (d) recover our actual, reasonable, documented loss.",
    'You must pay us our actual, reasonable cost of replacing a lost or unreturned key, fob or access item and, where reasonably needed to keep the premises secure, of changing the affected locks, alarm settings or access entries and cutting new keys for the team, including any locksmith call-out, shown by invoices. We do not charge for our own staff time and we add no profit or penalty.',
    'Nothing is charged where the loss was not caused by your act, omission or negligence (for example, a theft that was not your fault and that you reported straight away), where the item had reached the end of its working life, or where we refused or failed to take the item when you tried to hand it back.',
    'By signing this agreement you agree that we may deduct any sum due under clause 7.2 from your wages, including your final pay. This applies only to losses that happen after you sign this agreement. Before deducting we will give you the calculation and invoices in writing at least seven days beforehand, consider your response, and let you appeal to a different manager where practicable. We pause the deduction while you challenge it. Where a deduction cannot lawfully be made from wages, we may require repayment by another reasonable method, within the same legal limits.',
    'If you think a charge is wrong, raise it with Billy Summers or Peter Pitcher in writing and we will not deduct until we have answered you in writing.',
    'Misusing, copying or keeping keys or access items without authority may be gross misconduct.',
  ])
)

const CLAUSE_8 = clause(
  'Ending this agreement',
  `<p class="clause-p" style="margin-top:0;">You may stop being a keyholder at any time by telling a manager. Clause 6 then applies. This agreement ends when your staff agreement ends or when we withdraw your keyholder role. Clauses 5, 6 and 7 continue to apply after it ends.</p>`
)

/** The printable agreement, with its two signature slots marked for signing. */
export function generateKeyholderAgreementHTML(data: KeyholderAgreementData): string {
  const ref = `ANC/KHA/${esc(data.year)}/${esc(data.initials)}`
  const F = { ref, logo: data.logoUrl }
  const worker = esc(data.workerName)

  const cover = `
<p class="cover-kicker">Keys, fobs, cards and codes</p>
<h1 class="cover-title">Keyholder agreement</h1>
<p class="lead"><b>Dated ${esc(data.agreementDate)}.</b></p>
<p class="section-label">Parties</p>
<div class="party">
  <span class="party-no">(1)</span>
  <p class="party-body"><span class="role">The company</span><b>Orange Jelly Limited</b> (company number 10537179, registered in England and Wales, registered office c/o Asml Tax &amp; Accounting Ltd, College House, 17 King Edwards Road, Ruislip, Middlesex HA4 7AE), trading as <b>The Anchor</b>, Horton Road, Stanwell Moor Village, Surrey TW19 6AQ (<b>&ldquo;we&rdquo;</b>, <b>&ldquo;us&rdquo;</b>).</p>
</div>
<div class="party">
  <span class="party-no">(2)</span>
  <p class="party-body"><span class="role">The keyholder</span><b>${worker}</b>, of ${esc(data.workerAddress)} (<b>&ldquo;you&rdquo;</b>).</p>
</div>
<p class="lead" style="margin-top:4mm;">This agreement sits alongside your staff agreement. If the two disagree about keys or access items, this agreement applies. Nothing in it removes any right you have by law.</p>
<p class="section-label">Agreed terms</p>`

  const signatures = `
<p class="section-label" style="margin-top:6mm;">Signatures</p>
<p class="sign-intro">By signing below, both parties confirm they have read and agree to this keyholder agreement, dated ${esc(data.agreementDate)}. Keep a signed copy for your records.</p>
<div class="sign-grid">
  <div class="sign-card">
    <p class="sign-card-h">Signed for and on behalf of Orange Jelly Limited (t/a The Anchor)</p>
    <p class="sign-card-sub">Manager issuing this agreement: ${esc(data.managerName)}</p>
    ${signatureSlot(KEYHOLDER_SLOT_COMPANY)}
  </div>
  <div class="sign-card">
    <p class="sign-card-h">Signed by the keyholder</p>
    <p class="sign-card-sub">${worker}</p>
    ${signatureSlot(KEYHOLDER_SLOT_WORKER)}
  </div>
</div>`

  const bodies = [
    `${cover}\n${clauses(0, [CLAUSE_1, CLAUSE_2, CLAUSE_3])}`,
    clauses(3, [CLAUSE_4, CLAUSE_5, CLAUSE_6]),
    `${clauses(6, [CLAUSE_7, CLAUSE_8])}\n${signatures}`,
  ]
  const sheets = bodies.map((body, i) => sheet(F, body, i + 1, bodies.length)).join('\n')

  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${KEYHOLDER_AGREEMENT_TITLE}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=Outfit:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
<style>${STYLE}</style>
</head>
<body>
<div class="stage">
${sheets}
</div>
</body>
</html>`
}
