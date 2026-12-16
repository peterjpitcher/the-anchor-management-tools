---
paths:
  - "src/app/(authenticated)/receipts/**"
  - "src/app/api/receipts/**"
  - "src/lib/receipts/**"
---

# Receipt operations

Before any receipt run (finding and attaching receipts for outstanding lines), follow the second brain playbook "Receipts playbook (The Anchor)": `python3 "/Users/peterpitcher/Cursor/1 My Agents/scripts/brain.py" show --as claude "Receipts playbook (The Anchor)"`. It holds the procedure. The dated run log (counts, matches, blockers, supplier notes and the VAT recovery watchlist) is `/Users/peterpitcher/Library/Mobile Documents/com~apple~CloudDocs/2. The Anchor/02 Finance/Receipts & Invoices/Receipt run log.md`, and supplier sign-in details are in `/Users/peterpitcher/Secure (to encrypt)/vendor-login-index.md` (Peter, 15 December 2026). Update the run log and the login index after every run with confirmed URLs, usernames and account labels, MFA requirements, matching rules and blockers. Never store passwords, password fragments, recovery answers or one-time codes; keep credentials in Chrome Password Manager. During every run, also review and update the run log's VAT recovery watchlist: compare each vendor with its past VAT treatment and record any unusual missing VAT, rate change, refund, credit note or overseas reverse-charge issue. At the end of every run, update the playbook with what was learnt (what slowed the run, what failed, the fastest route per supplier), so each run is faster than the last, and claim VAT on everything possible (Peter, 15 December 2026).
