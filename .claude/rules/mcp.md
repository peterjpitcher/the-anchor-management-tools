---
paths:
  - "src/lib/mcp/**"
  - "src/app/api/mcp/**"
  - "src/app/actions/**"
  - "src/app/api/**"
  - "supabase/migrations/**"
  - "tests/guards/mcp-manifest.test.ts"
  - "tests/api/mcpRoute.test.ts"
  - "docs/agent-mcp.md"
---

# Agent access (MCP): keep it in step

`POST /api/mcp` lets Peter's agents view and change everything in the app as Peter's own account (owner decision, 10 November 2026: everything, contact details included, for his use only). It is a bridge over the app's own server actions, staff API routes and tables, so the app's rules apply to agents unchanged. How it works and how to connect an agent: `docs/agent-mcp.md`.

- Adding, renaming or removing a server action, an API route or a table, or changing an action's parameters: run `npm run mcp:manifest` and commit `src/lib/mcp/generated/`. `tests/guards/mcp-manifest.test.ts` fails until you do.
- A new action: check its read-only classing in `src/lib/mcp/generated/actions.json` (`npm run mcp:manifest -- --why <module.action>` shows what makes it a write), and correct it in `src/lib/mcp/action-overrides.ts` if the check got it wrong. A new read-only Postgres function an action reads through goes on `READ_ONLY_RPCS` in `src/lib/mcp/manifest/build.ts` only once its definition in production has been checked. Give it a doc comment: agents read it through `describe_action`.
- A feature an agent cannot reach through an action, a staff route or `query_records` (a new kind of capability): add a tool in `src/lib/mcp/server.ts`, with a test in `tests/api/mcpRoute.test.ts`.
- A change to how agents use it (tools, auth, the acting account): update `docs/agent-mcp.md`.

