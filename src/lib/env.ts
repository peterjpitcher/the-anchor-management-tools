import { z } from 'zod';

// Define the schema for environment variables
const envSchema = z.object({
  // Public variables (available to client and server)
  NEXT_PUBLIC_SUPABASE_URL: z.string().url('NEXT_PUBLIC_SUPABASE_URL must be a valid URL'),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1, 'NEXT_PUBLIC_SUPABASE_ANON_KEY is required'),
  NEXT_PUBLIC_APP_URL: z.string().url('NEXT_PUBLIC_APP_URL must be a valid URL'),
  NEXT_PUBLIC_CONTACT_PHONE_NUMBER: z.string().optional(),
  // Base URL for links sent to guests (/g/<token>/...). Optional: unset (or empty) means the app
  // URL, so local and preview builds keep working. Production sets https://l.the-anchor.pub.
  NEXT_PUBLIC_GUEST_APP_URL: z
    .string()
    .optional()
    .refine(
      (value) => !value || value.trim() === '' || z.string().url().safeParse(value.trim()).success,
      'NEXT_PUBLIC_GUEST_APP_URL must be a valid URL when set'
    ),
  
  // Server-only variables
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1, 'SUPABASE_SERVICE_ROLE_KEY is required'),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_PHONE_NUMBER: z.string().optional(),
  TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),
  TWILIO_WHATSAPP_FROM: z.string().optional(),
  TWILIO_WHATSAPP_MESSAGING_SERVICE_SID: z.string().optional(),
  TWILIO_WHATSAPP_APPROVED_TEMPLATE_KEYS: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  // The public key the till's bill page needs to load Stripe.js (till bill payments). Not a secret.
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  SUSPEND_EVENT_SMS: z.string().optional(),
  SUSPEND_ALL_SMS: z.string().optional(),
  SUSPEND_ALL_COMMS: z.string().optional(),
  COMMUNICATION_CAPTURE_BODY_MEDIA_ENABLED: z.string().optional(),
  SMS_SAFETY_GUARDS_ENABLED: z.string().optional(),
  SMS_SAFETY_GLOBAL_HOURLY_LIMIT: z.string().optional(),
  SMS_SAFETY_RECIPIENT_HOURLY_LIMIT: z.string().optional(),
  SMS_SAFETY_RECIPIENT_DAILY_LIMIT: z.string().optional(),
  SMS_SAFETY_IDEMPOTENCY_TTL_HOURS: z.string().optional(),
  EVENT_ENGAGEMENT_SEND_GUARD_WINDOW_MINUTES: z.string().optional(),
  EVENT_ENGAGEMENT_HOURLY_SEND_GUARD_LIMIT: z.string().optional(),
  SUNDAY_PREORDER_SEND_GUARD_WINDOW_MINUTES: z.string().optional(),
  SUNDAY_PREORDER_SEND_GUARD_LIMIT: z.string().optional(),
  MAX_SUNDAY_PREORDER_SMS_PER_RUN: z.string().optional(),
  PARKING_SEND_GUARD_WINDOW_MINUTES: z.string().optional(),
  PARKING_SEND_GUARD_LIMIT: z.string().optional(),
  CRON_SECRET: z.string().min(1, 'CRON_SECRET is required'),
  // Till report emails: in live mode only these comma separated addresses are sent to.
  TILL_REPORT_EMAIL_MODE: z.string().optional(),
  TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS: z
    .string()
    .optional()
    .refine(
      (value) =>
        (value ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '')
          .every((entry) => z.string().email().safeParse(entry).success),
      'TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS must be comma separated email addresses'
    ),
  // Till supplier order emails: in live mode only these comma separated addresses are sent to.
  // An empty or unset list is valid here and refuses every supplier address at send time.
  TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS: z
    .string()
    .optional()
    .refine(
      (value) =>
        (value ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '')
          .every((entry) => z.string().email().safeParse(entry).success),
      'TILL_SUPPLIER_EMAIL_ALLOWED_RECIPIENTS must be comma separated email addresses'
    ),

  // Webhook configuration
  WEBHOOK_BASE_URL: z.string().url().optional(),
  NEXT_PUBLIC_SITE_URL: z.string().url().optional(),
  SKIP_TWILIO_SIGNATURE_VALIDATION: z.string().optional(),

  // The voucher QR on printed cards and return-visit emails: on only when exactly "true" (A14).
  VOUCHER_QR_ENABLED: z.string().optional(),
}).superRefine((value, ctx) => {
  const listed = (value.TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS ?? '').split(',').some((entry) => entry.trim() !== '')
  if (value.TILL_REPORT_EMAIL_MODE === 'live' && !listed) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS'],
      message: 'TILL_REPORT_EMAIL_ALLOWED_RECIPIENTS is required when TILL_REPORT_EMAIL_MODE is live',
    })
  }
});

// Create a type from the schema
type Env = z.infer<typeof envSchema>;

// Validate environment variables
function validateEnv(): Env {
  const withTestDefaults =
    process.env.NODE_ENV === 'test'
      ? {
          NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54321',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
          NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
          ...process.env,
        }
      : process.env;

  try {
    return envSchema.parse(withTestDefaults);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues = error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`);
      throw new Error(`Environment validation failed:\n${issues.join('\n')}`);
    }
    throw error;
  }
}

// Export validated environment variables
export const env = validateEnv();

/**
 * The app's own base URL (NEXT_PUBLIC_APP_URL, validated above) without a trailing slash, for
 * building absolute links such as `${getAppUrl()}/g/<token>/manage-booking`.
 *
 * There is deliberately no fallback. A missing or malformed value fails validation when this
 * module loads, and so fails the build, rather than sending a guest a localhost link.
 */
export function getAppUrl(): string {
  return env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, '');
}

/**
 * The base URL for every link a guest is sent (`/g/<token>/manage-booking`, table and event
 * payment, confirm-booking and the rest), without a trailing slash. Customers see a The Anchor
 * address (NEXT_PUBLIC_GUEST_APP_URL, https://l.the-anchor.pub in production) rather than the
 * management app's own host.
 *
 * Unset or empty, it is the app URL, so local runs and previews still produce working links. Staff
 * links, webhooks, CSP and CORS stay on getAppUrl(). Every function that writes a `/g/` URL must
 * use this one; tests/guards/guest-link-base.test.ts fails if one reads the app URL instead.
 */
export function getGuestAppUrl(): string {
  const configured = env.NEXT_PUBLIC_GUEST_APP_URL?.trim();
  return (configured ? configured : env.NEXT_PUBLIC_APP_URL).replace(/\/+$/, '');
}

// Webhook callbacks default to the app's own URL, which is required, so there is no further
// fallback.
const WEBHOOK_BASE_URL =
  env.WEBHOOK_BASE_URL ||
  env.NEXT_PUBLIC_SITE_URL ||
  env.NEXT_PUBLIC_APP_URL;

// Twilio webhook endpoints
export const TWILIO_STATUS_CALLBACK = `${WEBHOOK_BASE_URL}/api/webhooks/twilio`;
export const TWILIO_STATUS_CALLBACK_METHOD = 'POST' as const;

// Export helper functions for optional features
const isSmsEnabled = () => {
  const hasTwilioCredentials = Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
  const hasSmsSender = Boolean(env.TWILIO_PHONE_NUMBER || env.TWILIO_MESSAGING_SERVICE_SID);
  return hasTwilioCredentials && hasSmsSender;
};

const isServerActionEnabled = () => {
  return !!env.SUPABASE_SERVICE_ROLE_KEY;
};

// Check if Twilio signature validation should be skipped (development only)
export const skipTwilioSignatureValidation = () => {
  return process.env.NODE_ENV === 'development' && env.SKIP_TWILIO_SIGNATURE_VALIDATION === 'true';
};
