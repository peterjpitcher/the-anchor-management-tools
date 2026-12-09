---
paths:
  - "tests/**"
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "**/__tests__/**"
  - "vitest*.ts"
  - "vitest.setup.ts"
---

# Tests

- **Tests run in two zones.** Assertions built from host-local dates pass under `npm test` (London) and fail under `npm run test:utc`; build them with `dateUtils`.
- **Component tests race auto-selection.** Wait for the component's own selection to land (`waitFor` on the loader call) before clicking something that changes it; anchor async assertions with `findBy*`, and scope an absence assertion inside the container that must be open. Raising a `waitFor` timeout hides the race.
- **Deleting a module:** grep `src/`, `scripts/` and `tests/` (a test is an importer) and run `npm test`; `tsc --noEmit` skips the tests tree.
