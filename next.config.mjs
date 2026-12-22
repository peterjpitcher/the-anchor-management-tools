import { withSentryConfig } from '@sentry/nextjs/config'

const appOrigin = process.env.NEXT_PUBLIC_APP_URL || 'https://management.orangejelly.co.uk'
const isDevelopment = process.env.NODE_ENV !== 'production'
// Vercel sets VERCEL=1 in its build environment; it is unset locally and in GitHub CI.
const isVercelBuild = process.env.VERCEL === '1'

const scriptSources = [
  "'self'",
  "'unsafe-inline'",
  ...(isDevelopment ? ["'unsafe-eval'"] : []),
  'https://www.paypal.com',
  'https://www.paypalobjects.com',
  // Cloudflare Turnstile widget (recruitment interview booking page)
  'https://challenges.cloudflare.com',
]

const connectSources = [
  "'self'",
  'https://*.supabase.co',
  'wss://*.supabase.co',
  'https://api-m.paypal.com',
  'https://api-m.sandbox.paypal.com',
  'https://www.paypal.com',
  ...(isDevelopment ? ['http://localhost:*', 'http://127.0.0.1:*', 'ws://localhost:*', 'ws://127.0.0.1:*'] : []),
]

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  `script-src ${scriptSources.join(' ')}`,
  `connect-src ${connectSources.join(' ')}`,
  "frame-src 'self' https://www.paypal.com https://*.paypal.com https://challenges.cloudflare.com",
  "worker-src 'self' blob:",
  "media-src 'self' data: blob: https:",
  "manifest-src 'self'",
  'upgrade-insecure-requests',
].join('; ')

const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000' },
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: [
      'accelerometer=()',
      'bluetooth=()',
      'camera=()',
      'geolocation=()',
      'gyroscope=()',
      'magnetometer=()',
      'microphone=()',
      'payment=()',
      'serial=()',
      'usb=()',
    ].join(', '),
  },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  { key: 'Access-Control-Allow-Origin', value: appOrigin },
  { key: 'Vary', value: 'Origin' },
]

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  // On Vercel only, `next build` skips its own type-check, the build's biggest memory peak (about
  // 6 GB of the 8 GB machine). The required GitHub check `build-and-lint` already runs
  // `npm run lint` and `npx tsc --noEmit` before anything can merge to main, so nothing reaches
  // Vercel unchecked. Local and CI builds (VERCEL unset) still type-check. Next 16 no longer lints
  // during `next build` at all (the old `eslint.ignoreDuringBuilds` option is gone). See
  // tasks/discovery-2026-12-12-app-weight.md.
  typescript: { ignoreBuildErrors: isVercelBuild },
  // The recruitment PDFs read the logo off disk and inline it, rather than fetching
  // it over HTTP from inside the function. Next does not trace public/ files on its
  // own, so name it here or the serverless bundle ships without it.
  outputFileTracingIncludes: {
    // The two document logos go into every route's bundle. Documents are generated from API
    // routes and from server actions on many pages, and the logo helpers
    // (src/lib/pdf/document-logo.ts and anchor-logo.ts) leave the logo out, without an error,
    // when the file is absent. Left to automatic tracing, the Orange Jelly logo reached some
    // pages only by luck of bundling, and the private booking page, which generates the payment
    // statement, did not get The Anchor logo at all. Both files are small.
    // tests/guards/document-logo-tracing.test.ts keeps this entry in place.
    '/**': [
      './public/orange-jelly/logo-horizontal-document.png',
      './public/booking-confirmation/anchor-logo-black.png',
      // The handwriting font stamped onto typed signatures (src/lib/signing/uploads/font.ts reads it
      // with fs). Finishing runs from the signer's complete route, the staff download route, the
      // signing-reminders cron and Send, so it goes into every route's bundle.
      // tests/guards/signing-font-tracing.test.ts keeps this entry in place.
      './public/fonts/signing/Allura-Regular.ttf',
    ],
    '/api/recruitment/applications/[id]/interview-kit': ['./public/booking-confirmation/anchor-logo-black.png'],
    '/api/recruitment/applications/[id]/trial-brief': ['./public/booking-confirmation/anchor-logo-black.png'],
    // Same reason: the artwork compositor reads the venue logo off disk and
    // stamps it onto the generated image. Both colours are named because the
    // choice is made per placement at request time.
    '/api/events/[id]/artwork/composite': [
      './public/guest/anchor-logo-white.png',
      './public/guest/anchor-logo-black.png',
    ],
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
      {
        // Listed after the catch-all so it wins for this key. Emails load this one logo from
        // mail clients on another origin, which same-origin refuses (a broken image in
        // Outlook). A public brand mark with nothing private in it; no other path is loosened.
        source: '/orange-jelly/logo-horizontal.png',
        headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' }],
      },
    ]
  },
  async redirects() {
    return [
      {
        // The /rota/print page was superseded by /api/rota/pdf and has been
        // removed. Next forwards the query string automatically when the
        // destination has none of its own, so saved ?week= links keep working.
        // Temporary (307) rather than permanent, so a browser never pins the
        // redirect in its cache if the path is ever reused.
        source: '/rota/print',
        destination: '/api/rota/pdf',
        permanent: false,
      },
      {
        // The singular /private-booking/* URLs were aliases of the private
        // bookings pages. Nothing in the app builds them any more, but old
        // calendar entries and emails may, so they redirect to the real pages
        // (owner decision, 26 September 2026).
        source: '/private-booking/:id',
        destination: '/private-bookings/:id',
        permanent: true,
      },
      {
        source: '/private-booking/:id/edit',
        destination: '/private-bookings/:id/edit',
        permanent: true,
      },
    ]
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'tfcasgxopxegwrabvwat.supabase.co',
        port: '',
        pathname: '/storage/v1/object/public/**',
      },
    ],
  },
  experimental: {
    // This project has a large route graph and Vercel's 8 GB builder was killed
    // between compilation and type-checking. These low-risk Next.js options
    // reduce peak Webpack memory and keep the build worker enabled despite the
    // custom webpack hook below.
    webpackMemoryOptimizations: true,
    webpackBuildWorker: true,
    serverActions: {
      bodySizeLimit: '20mb',
    },
  },
  serverExternalPackages: [
    'exceljs',
    'pdfkit',
    'puppeteer',
    'puppeteer-core',
    '@tootallnate/quickjs-emscripten',
    '@googleapis/calendar',
    'googleapis-common',
    'microsoft-graph-client',
    'officeparser',
    'pdf-lib',
    '@pdf-lib/fontkit',
    'file-type',
    'fs',
    'path',
    'os',
    // Transitive dependencies that crash the build
    'agent-base',
    'https-proxy-agent',
    'pac-proxy-agent',
    'proxy-agent',
    'google-auth-library',
    'basic-ftp',
    'ftp',
    'get-uri',
    'data-uri-to-buffer',
  ],
  webpack: (config, { dev }) => {
    // Production builds have intermittently emitted server chunks with stale paths.
    if (!dev || process.env.NEXT_DISABLE_WEBPACK_CACHE === '1') {
      config.cache = false
    }
    if (Array.isArray(config.externals)) {
      config.externals.push('@napi-rs/canvas')
    }

    return config
  },
};

// Sentry error tracking. Browser reports go through our own /api/monitoring route (a tunnel), so the
// CSP connect-src stays 'self' and ad blockers do not drop them. The route is under /api, which
// src/proxy.ts treats as public. Source maps upload only when SENTRY_AUTH_TOKEN is set and
// SENTRY_UPLOAD_SOURCEMAPS is 'true' (see below) and client source maps are removed from the build
// output afterwards, so they are never served publicly.
/** @type {import('next').NextConfig} */
const sentryWrappedConfig = withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  telemetry: false,
  tunnelRoute: '/api/monitoring',
  widenClientFileUpload: true,
  // Source maps are generated and uploaded only when SENTRY_UPLOAD_SOURCEMAPS is 'true' as well as the
  // token being set. With the token alone the SDK makes full server and browser maps, and the build
  // ran out of memory on Vercel's 8 GB machine (SIGKILL, 12 December 2026), blocking every deploy. Retried
  // on 13 December 2026: 5 of 9 production builds were SIGKILLed, so it is off. See docs/claude/integrations.md.
  sourcemaps: { upload: process.env.SENTRY_UPLOAD_SOURCEMAPS === 'true', delete: true },
  // Drops the SDK's own debug logging from the bundle (the old `disableLogger`), its tracing code
  // (tracesSampleRate is 0 in src/lib/sentry/options.ts and nothing starts a span) and the Session
  // Replay pieces (no replayIntegration is added: see src/instrumentation-client.ts). Turn
  // excludeTracing off before ever raising tracesSampleRate or calling Sentry.startSpan.
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeTracing: true,
    excludeReplayIframe: true,
    excludeReplayShadowDom: true,
    excludeReplayWorker: true,
  },
  webpack: { automaticVercelMonitors: false },
  // A failed upload must never fail a production build.
  errorHandler: (error) => {
    console.warn(`Sentry build step failed, continuing: ${error.message}`)
  },
});

export default sentryWrappedConfig;
