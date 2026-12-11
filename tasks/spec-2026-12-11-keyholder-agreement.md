# Spec: keyholder agreement (release 2), 11 December 2026

Peter approved on 11 December 2026: ticking "keyholder" on an employee sends them a keyholder agreement to sign online; the manager gets the signed copy, then hands over keys. Wording based on the 9 December draft (Document A), without the separate deduction consent (Document B is dropped) and without a per-incident cap.

## Behaviour

- New signing kind `keyholder_agreement` (employee subject, generator source, company signs as sender, worker signs; no guardian: keyholders must be 18 or over).
- Trigger: when an employee is saved (edit form or onboarding) and `keyholder_status` goes from false (or null) to true, the save action issues the agreement using the signed-in manager as sender, exactly like `sendEmploymentAgreement` (same identity check, same refusals: left, under 18, blanks). If it cannot be issued, the save still succeeds and the manager sees a clear error saying the keyholder agreement was not sent and why (fail visibly, not silently). No issue if one is already outstanding or signed.
- A "Send keyholder agreement" action on the employee's Signing tab for a keyholder with none outstanding or signed (covers existing keyholders when Peter chooses; nothing is sent automatically to existing keyholders).
- Under 18: the tick is refused with a message ("Keyholders must be 18 or over").
- Completion: the manager who sent it gets the signed copy by the existing notify path; completion hook records nothing else (no checklist column).
- MCP manifest regenerated.
- Migration: widen `signing_documents_kind_check` to add `keyholder_agreement` (drop and re-add with the full list). Needs Peter's yes on the exact SQL before apply.

## Wording (Ref ANC/KHA/{year}/{initials})

Between Orange Jelly Limited (company number 10537179, registered in England and Wales, registered office c/o Asml Tax & Accounting Ltd, College House, 17 King Edwards Road, Ruislip, Middlesex HA4 7AE), trading as The Anchor, Horton Road, Stanwell Moor Village, Surrey TW19 6AQ ("we", "us") and {worker name}, of {address} ("you").

This agreement sits alongside your staff agreement. If the two disagree about keys or access items, this agreement applies. Nothing in it removes any right you have by law.

1. Becoming a keyholder
1.1 You are a keyholder from the date this agreement is signed by both of us. We may withdraw that at any time by telling you, in person or in writing. Being a keyholder does not guarantee any shifts.
1.2 You can be a keyholder only if you are 18 or over, have the right to work in the UK, have completed our keyholder training, and have signed this agreement.
1.3 Time you spend opening, locking up, on alarm duties and on call-outs is paid working time under your staff agreement.

2. What you may do
2.1 Use your keys and codes to open up, lock up and secure The Anchor for shifts we have given you or asked you to cover, following our opening and closing procedure in the staff handbook.
2.2 Do not use them for any other purpose or at any other time unless a manager has asked you to.

3. Looking after keys, fobs, cards and codes (3.1 to 3.5 as the 9 December draft).

4. If something goes wrong (4.1 to 4.3 as the draft; 4.1 names the contacts directly: Billy Summers 07956 315214, Peter Pitcher 07990 587315, duty manager 01753 682707; 4.3 within 24 hours. Keep the document self-contained: no clause numbers from the staff agreement, because existing staff may be on the older agreement).

5. Key register
5.1 We record every item you are given in the key register. You sign the register for each item when you receive it and when you hand it back, and you can have a copy of your entry.
5.2 As the draft.

6. Handing keys back: as the draft with 2 working days, 24 hours, 12 weeks.

7. Lost or unreturned items
7.1 As the draft 7.1.
7.2 "You must pay us our actual, reasonable cost of replacing a lost or unreturned key, fob or access item and, where reasonably needed to keep the premises secure, of changing the affected locks, alarm settings or access entries and cutting new keys for the team, including any locksmith call-out, shown by invoices. We do not charge for our own staff time and we add no profit or penalty."
7.3 Draft 7.4 (no charge where the loss was not your fault and you reported it straight away, where the item reached the end of its working life, or where we refused or failed to take the return).
7.4 "By signing this agreement you agree that we may deduct any sum due under clause 7.2 from your wages, including your final pay. This applies only to losses that happen after you sign this agreement. Before deducting we will give you the calculation and invoices in writing at least seven days beforehand, consider your response, and let you appeal to a different manager where practicable. We pause the deduction while you challenge it. Where a deduction cannot lawfully be made from wages, we may require repayment by another reasonable method, within the same legal limits."
7.5 If you think a charge is wrong, raise it with Billy Summers or Peter Pitcher in writing and we will not deduct until we have answered you in writing. 7.6 Misusing, copying or keeping keys or access items without authority may be gross misconduct.

8. Ending this agreement: as the draft.

Signatures: company (sender) and keyholder, same signature block markup as the worker agreement.
