import { z } from 'zod';
import { formatPhoneForStorage as normalizePhoneForStorage } from '@/lib/utils';
import { parsePhoneNumberFromString } from 'libphonenumber-js';

// Phone number validation
const ukPhoneRegex = /^(?:\+44|0)\d{10}$/;
const internationalPhoneRegex = /^\+[1-9]\d{7,14}$/;
const phoneInputRegex = /^[+0-9()\-\s]{7,25}$/;

const basePhoneSchema = z.string()
  .trim()
  .regex(phoneInputRegex, {
    message: 'Please enter a valid phone number'
  })
  .refine((value) => {
    try {
      normalizePhoneForStorage(value);
      return true;
    } catch {
      return false;
    }
  }, {
    message: 'Please enter a valid phone number'
  });

const phoneSchema = basePhoneSchema
  .or(z.literal('')) // Allow empty
  .or(z.null())
  .optional();

const requiredPhoneSchema = basePhoneSchema;

// Date validation
const futureDateSchema = z.string()
  .refine((date) => {
    const inputDate = new Date(date);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return inputDate >= today;
  }, {
    message: 'Date must be today or in the future'
  });

const pastDateSchema = z.string()
  .refine((date) => {
    const inputDate = new Date(date);
    const today = new Date();
    return inputDate <= today;
  }, {
    message: 'Date cannot be in the future'
  });

// Email validation
const emailSchema = z.string()
  .email('Please enter a valid email address')
  .min(1, 'Email is required');

export const optionalEmailSchema = z
  .string()
  .trim()
  .email('Please enter a valid email address')
  .max(255, 'Email is too long')
  .optional();

// Name validation
const nameSchema = z.string()
  .min(1, 'Name is required')
  .max(100, 'Name is too long')
  .regex(/^[a-zA-Z\s\-']+$/, 'Name contains invalid characters');

// Optional name field — allows empty string or undefined, validates characters if provided
const optionalNameField = z
  .string()
  .max(100, 'Name is too long')
  .regex(/^[a-zA-Z\s\-']*$/, 'Name contains invalid characters')
  .optional()
  .transform(v => v?.trim() ?? '');

// Common schemas

/**
 * The customer form sends a default country code beside the number, so a number typed without
 * its +code is read as that country's. The phone is checked in superRefine, once both are
 * known; the shared phoneSchema always assumed the UK, so a valid Irish or Spanish local number
 * was refused before the service, which does honour the code, ever saw it.
 */
export const customerSchema = z
  .object({
    first_name: optionalNameField,
    last_name: optionalNameField,
    mobile_number: z
      .string()
      .trim()
      .regex(phoneInputRegex, { message: 'Please enter a valid phone number' })
      .or(z.literal(''))
      .or(z.null())
      .optional(),
    default_country_code: z.string().regex(/^\d{1,4}$/, 'Invalid default country code').optional(),
    email: optionalEmailSchema,
    sms_opt_in: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.mobile_number) {
      try {
        normalizePhoneForStorage(data.mobile_number, { defaultCountryCode: data.default_country_code });
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Please enter a valid phone number',
          path: ['mobile_number'],
        });
      }
    }

    if (!(data.first_name || data.last_name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one of first name or last name is required',
        path: ['first_name'],
      });
    }
  });

const eventSchema = z.object({
  name: z.string().min(1, 'Event name is required'),
  date: futureDateSchema,
  time: z.string().regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, 'Invalid time format'),
  capacity: z.number().min(1, 'Capacity must be at least 1').max(500),
  category_id: z.string().uuid().optional(),
});

const bookingSchema = z.object({
  event_id: z.string().uuid(),
  customer_id: z.string().uuid(),
  seats: z.number().min(1, 'At least 1 ticket required').max(20, 'Maximum 20 tickets per booking'),
});

// Helper functions
function formatPhoneForDisplay(phone: string | null): string {
  if (!phone) return '';

  try {
    const canonical = normalizePhoneForStorage(phone);
    const parsed = parsePhoneNumberFromString(canonical);
    if (!parsed) {
      return phone;
    }

    if (parsed.countryCallingCode === '44') {
      const national = parsed.nationalNumber;
      if (national.length === 10) {
        return `0${national.slice(0, 4)} ${national.slice(4)}`;
      }
    }

    return parsed.formatInternational();
  } catch {
    return phone;
  }
}

function formatPhoneForStorage(phone: string): string {
  if (!phone) return '';
  return normalizePhoneForStorage(phone);
}

// Sanitization helpers
function sanitizeInput(input: string): string {
  return input
    .trim()
    .replace(/[<>]/g, '') // Remove potential HTML
    .slice(0, 1000); // Limit length
}

function sanitizeName(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z\s\-']/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 100);
}

// Receipts workspace
export const receiptTransactionStatusSchema = z.enum([
  'pending',
  'completed',
  'auto_completed',
  'no_receipt_required',
  'cant_find',
]);

/**
 * What a rule may do to a payment's status: leave it pending, or mark it as needing no receipt.
 * A rule cannot mark a payment completed (that needs a receipt or a written reason) or "can't
 * find" (that is something a person concludes after looking).
 */
export const receiptRuleOutcomeSchema = z.enum(['pending', 'no_receipt_required'], {
  message: 'A rule can leave a transaction pending or mark it as not needing a receipt',
});

const receiptClassificationSourceSchema = z.enum(['ai', 'manual', 'rule', 'import', 'invoice', 'ai_accepted']);

export const receiptExpenseCategorySchema = z.enum([
  'Total Staff',
  'Business Rate',
  'Water Rates',
  'Heat/Light/Power',
  'Premises Repairs/Maintenance',
  'Equipment Repairs/Maintenance',
  'Gardening Expenses',
  'Buildings Insurance',
  'Maintenance and Service Plan Charges',
  'Licensing',
  'Tenant Insurance',
  'Entertainment',
  'Sky / PRS / Vidimix',
  'Marketing/Promotion/Advertising',
  'Print/Post Stationary',
  'Telephone',
  'Travel/Car',
  'Waste Disposal/Cleaning/Hygiene',
  'Third Party Booking Fee',
  'Accountant/StockTaker/Professional Fees',
  'Bank Charges/Credit Card Commission',
  'Equipment Hire',
  'Sundries/Consumables',
  'Drinks Gas',
]);

export const receiptSourceTypeSchema = z.enum(['bank', 'amex']);

const receiptRuleDirectionSchema = z.enum(['in', 'out', 'both']);
export const receiptRuleKindSchema = z.enum([
  'standard',
  'payroll',
  'tax',
  'income_settlement',
  'utility',
  'bank_fee',
  'receipt_not_required',
]);

export const receiptRuleSchema = z.object({
  name: z.string().min(1, 'Rule name is required').max(120, 'Keep the name under 120 characters'),
  // Absent means "leave the stored description alone" (a caller that sends no description
  // field, such as a rule made from a bulk group), null means "clear it". See getRuleFormData
  // in receiptMutations.ts.
  description: z.string().trim().max(500).nullable().optional(),
  priority: z.number().int().min(0).max(100000).optional(),
  kind: receiptRuleKindSchema.default('standard'),
  // The "Mark reviewed" box. It has to be named here: zod drops any key the schema does not
  // list, and for a long time that silently threw the tick away before the rule was saved.
  reviewed: z.boolean().optional(),
  match_description: z.string().trim().max(300).refine(
    (val) => {
      if (!val) return true
      // A comma written `\,` belongs to the keyword and does not separate two.
      return val.replace(/\\,/g, 'x').split(',').every((t) => t.trim().length > 0)
    },
    { message: 'Match description must not contain empty tokens (check for double commas)' }
  ).optional(),
  match_transaction_type: z.string().trim().max(120).optional(),
  match_direction: receiptRuleDirectionSchema.default('both'),
  match_min_amount: z.number().nonnegative().optional(),
  match_max_amount: z.number().nonnegative().optional(),
  // A rule with no outcome chosen only classifies. Closing a payment has to be asked for.
  auto_status: receiptRuleOutcomeSchema.default('pending'),
  set_vendor_name: z.string().trim().max(120).optional(),
  set_expense_category: receiptExpenseCategorySchema.optional(),
  // The rule marks its payments "no category applies". Never together with a category.
  set_no_category: z.boolean().optional(),
}).refine((data) => !(data.set_no_category && data.set_expense_category), {
  path: ['set_expense_category'],
  message: 'A rule sets a category or "no category applies", not both',
}).refine((data) => {
  // Direction and amount only narrow a match. On their own they would catch every otherwise
  // unmatched payment going that way, so a rule needs words to look for or a bank type.
  return Boolean(data.match_description || data.match_transaction_type);
}, {
  path: ['match_description'],
  message: 'Add match keywords or a bank transaction type before saving this rule',
}).refine((data) => {
  if (data.match_min_amount != null && data.match_max_amount != null) {
    return data.match_min_amount <= data.match_max_amount;
  }
  return true;
}, {
  path: ['match_max_amount'],
  message: 'Max amount must be greater than or equal to min amount',
});

export const receiptMarkSchema = z.object({
  transaction_id: z.string().uuid('Transaction reference is invalid'),
  status: receiptTransactionStatusSchema,
  note: z.string().trim().max(500).optional(),
  receipt_required: z.boolean().optional(),
});

export const receiptQuarterExportSchema = z.object({
  year: z.number().int().min(2020, 'Select a realistic year').max(2100),
  quarter: z.number().int().min(1).max(4),
});

export const pnlExportSchema = z.object({
  timeframe: z.enum(['1m', '3m', '12m']).default('12m'),
  format: z.enum(['pdf', 'xlsx']).default('pdf'),
});
