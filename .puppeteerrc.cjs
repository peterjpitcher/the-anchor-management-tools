/**
 * Full `puppeteer` is a dev dependency for local PDF rendering and the browser test scripts; it
 * downloads its own Chrome on install. Production renders with `puppeteer-core` and
 * `@sparticuz/chromium` (src/lib/pdf-generator.ts), so Vercel builds (VERCEL=1) skip that download.
 */
module.exports = {
  skipDownload: process.env.VERCEL === '1',
}
