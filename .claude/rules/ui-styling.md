---
paths:
  - "src/ds/**"
  - "src/components/**"
  - "src/app/**/*.tsx"
  - "src/app/globals.css"
  - "src/lib/brand/**"
  - "src/lib/pdf/**"
  - "src/lib/utils.ts"
  - "tests/guards/design-tokens.test.ts"
---

# UI and styling

- Styling uses the design tokens in `src/app/globals.css` (`@theme static`). The rules are in `docs/standards/UI_UX.md` and every token shows live at `/settings/design-system`. The guard `tests/guards/design-tokens.test.ts` fails on new raw Tailwind colours, hex, pixel text sizes, off-scale radii or shadows and `dark:` classes (light theme only). Emails and PDFs take their colours from `src/lib/brand/palette.ts` (`STAFF` for Orange Jelly and staff, `GUEST` for guest-facing Anchor comms). Every downloadable document carries a logo (owner decision, 5 October 2026): Orange Jelly documents take the wordmark from `getDocumentLogoDataUri()` in `src/lib/pdf/document-logo.ts`, venue documents take The Anchor mark from `getAnchorLogoDataUri()` in `src/lib/pdf/anchor-logo.ts`. Which brand a document belongs to is listed in `docs/design/brief-orange-jelly.md` and `docs/design/brief-the-anchor.md`; a document that already carries The Anchor logo keeps it. Look at a rendered page before shipping a logo change: pdfkit and Chromium do not draw the same PNG the same way.
- **A styling pass that swaps a raw control for a DS component** gets a render test against the HEAD version: behaviour changes hide in that swap. Register every new token name in `cn()` (`extendTailwindMerge` in `src/lib/utils.ts`) or tailwind-merge drops it. Sidebar and brand decisions are in `docs/standards/UI_UX.md`.
