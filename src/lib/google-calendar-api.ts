/**
 * The one place the app loads Google's API client. Only Google Calendar is used, so this takes the
 * calendar-only package rather than the whole `googleapis` package, whose type definitions were 85%
 * of everything the type-check read (tasks/discovery-2026-12-12-app-weight.md). `auth` is the same
 * google-auth-library object `googleapis` exposed as `google.auth` (OAuth2, JWT, GoogleAuth), so
 * callers keep writing `google.calendar('v3')` and `new google.auth.JWT(...)` as before.
 *
 * Version notes: `@googleapis/calendar` 19 and later need Node 22, so it stays on 16. package.json
 * overrides `googleapis-common` to 8.0.1, the version `googleapis` used, because 8.0.2 and later pin
 * an older google-auth-library and would install a second copy.
 */
import { auth, calendar } from '@googleapis/calendar'

export const google = { auth, calendar }
