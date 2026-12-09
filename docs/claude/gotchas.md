# Known gotchas (each has bitten us)

- **`rota_shifts` inflates a naive no-show count.** `status='sick'`, `status='cancelled'` and open shifts (`is_open_shift=true`, `employee_id` NULL) are not people who failed to turn up; filter to `status='scheduled' AND is_open_shift=false AND employee_id IS NOT NULL`. A figure that contradicts the owner's knowledge of his own business means the query is wrong: re-run a subagent's aggregate yourself before presenting it.
- **Serialise provider errors field by field** (`code`, `message`, `details`, `hint` for Supabase; the enumerable fields for PayPal and Twilio). `JSON.stringify(error)` hides them.

## Specs and reviews

When the owner answers a specification review, fold the decisions into one self-contained handoff; never a review plus a separate addendum. Finding-level review checks each claim in isolation and misses one section contradicting another, so before calling a spec buildable, walk one object (an instance, a missed task, a rollback) through the whole document and check every section agrees about it.
