# The till's FOH routes

The new till (OJ-EPOS) shows today's bookings, vouchers, parking and upcoming events, and takes bookings, with the same access as the FOH iPad (owner, 29 November 2026).

- **Routes:** every `/api/foh/<path>` route has a copy at `/api/till/foh/<path>` that runs the same handler. `tests/api/tillFohRoute.test.ts` fails if an FOH route has no till copy.
- **Who it acts as:** the shared FOH login, whose auth user id is `TILL_FOH_USER_ID`. Each request runs signed in as that account (the same mechanism as the agent bridge, `src/lib/mcp/acting-context.ts`), so its role (`foh_staff`) decides what the till may do, through the usual permission checks, row level security and audit trail. Audit entries made through the till carry `via_till: { key: <key name> }`. With the variable unset or not an id, the routes answer 503 and act as nobody.
- **The key:** an API key holding the scope `till:foh` by name. The `*` wildcard does not open these routes: they show guest phone numbers and can send texts.
- **One difference:** the till seats a party whose required deposit is unpaid and answers `depositUnpaid: true` so staff check with a manager; the FOH iPad still refuses with 409 (`src/lib/foh/seat-booking.ts`).
- **Usage log:** `api_usage.endpoint` holds the till path with ids replaced by `{id}`.
