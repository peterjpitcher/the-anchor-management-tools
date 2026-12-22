/**
 * The one list of what moves to the rebuilt app: module names (the same as the new app's),
 * the waves, and which screens, API paths, scheduled jobs, permissions and server action files
 * belong to each. Read by every check in this folder. No imports.
 */
export const HANDOVER_MODULES = [
  'access', 'checklists', 'customers', 'employees', 'events', 'feedback', 'finance', 'hours',
  'invoicing', 'maintenance', 'marketing', 'menu', 'messaging', 'orangeJelly', 'parking',
  'payments', 'payroll', 'portal', 'privateHire', 'receipts', 'recruitment', 'rota', 'shortLinks',
  'signing', 'tableBookings', 'timeclock', 'vouchers',
] as const
export type HandoverModule = (typeof HANDOVER_MODULES)[number]

/** Section 9 of the rebuild spec. `menu` and `signing` belong to no wave (SW-24). */
export const WAVES = {
  wave1: ['invoicing', 'orangeJelly', 'receipts', 'finance'],
  wave2: ['access', 'employees', 'rota', 'timeclock', 'payroll', 'portal', 'recruitment', 'checklists', 'maintenance'],
  wave3: ['customers', 'hours', 'tableBookings', 'events', 'privateHire', 'parking', 'vouchers', 'shortLinks', 'feedback', 'marketing', 'messaging', 'payments'],
} as const satisfies Record<string, readonly HandoverModule[]>

export const MODULE_LABELS: Record<HandoverModule, string> = {
  access: 'Users and roles', checklists: 'Checklists', customers: 'Customers', employees: 'Employees',
  events: 'Events', feedback: 'Feedback', finance: 'Cashing up, mileage and MGD', hours: 'Opening hours',
  invoicing: 'Invoices and quotes', maintenance: 'Maintenance', marketing: 'Marketing',
  menu: 'Menu management', messaging: 'Messages', orangeJelly: 'Orange Jelly work', parking: 'Parking',
  payments: 'Till payments', payroll: 'Payroll', portal: 'Training and the staff portal',
  privateHire: 'Private bookings', receipts: 'Receipts and expenses', recruitment: 'Recruitment',
  rota: 'Rota and leave', shortLinks: 'Short links', signing: 'Documents to sign',
  tableBookings: 'Table bookings', timeclock: 'Timeclock', vouchers: 'Vouchers',
}

type PathRule = readonly [prefix: string, module: HandoverModule | null]

/** Staff screens. The longest matching prefix wins. */
const SCREEN_PATHS: readonly PathRule[] = [
  ['/checklists', 'checklists'], ['/cashing-up', 'finance'], ['/customers', 'customers'],
  ['/documents-to-sign', 'signing'], ['/employees', 'employees'], ['/events', 'events'],
  ['/expenses', 'receipts'], ['/feedback-inbox', 'feedback'], ['/insights', 'finance'],
  ['/invoices', 'invoicing'], ['/maintenance', 'maintenance'], ['/marketing', 'marketing'],
  ['/menu-management', 'menu'], ['/messages', 'messaging'], ['/mgd', 'finance'],
  ['/mileage', 'finance'], ['/oj-projects', 'orangeJelly'], ['/parking', 'parking'],
  ['/portal', 'portal'], ['/private-bookings', 'privateHire'], ['/quotes', 'invoicing'],
  ['/receipts', 'receipts'], ['/recruitment', 'recruitment'], ['/roles', 'access'],
  ['/rota', 'rota'], ['/short-links', 'shortLinks'], ['/signatures', 'signing'],
  ['/table-bookings', 'tableBookings'], ['/users', 'access'], ['/vouchers', 'vouchers'],
  ['/settings/budgets', 'finance'], ['/settings/business-hours', 'hours'],
  ['/settings/calendar-notes', 'events'], ['/settings/customer-labels', 'customers'],
  ['/settings/event-categories', 'events'], ['/settings/import-messages', 'messaging'],
  ['/settings/menu-target', 'menu'], ['/settings/pay-bands', 'payroll'], ['/settings/rota', 'rota'],
  ['/settings/signing-templates', 'signing'], ['/settings/sms-failures', 'messaging'],
  ['/settings/table-bookings', 'tableBookings'], ['/settings/training', 'portal'],
]

/**
 * API paths whose writes stop with a module. A `null` module is never refused: an opt-out, a
 * provider webhook, a hand-over call, or a POST that only reads.
 */
const API_PATHS: readonly PathRule[] = [
  ['/api/boh', 'tableBookings'], ['/api/customers', 'customers'], ['/api/customers/lookup', null],
  ['/api/event-bookings', 'events'], ['/api/event-interest', 'events'], ['/api/event-waitlist', 'events'],
  ['/api/events', 'events'], ['/api/external/create-booking', 'tableBookings'],
  ['/api/external/event-bookings', 'events'], ['/api/external/event-bookings/rebook', null],
  ['/api/external/performer-interest', 'events'], ['/api/external/table-bookings', 'tableBookings'],
  ['/api/feedback', 'feedback'], ['/api/foh', 'tableBookings'], ['/api/foh/event-bookings', 'events'],
  ['/api/foh/vouchers', 'vouchers'], ['/api/jobs', 'messaging'], ['/api/marketing', 'marketing'],
  ['/api/menu', 'menu'], ['/api/menu-management', 'menu'], ['/api/parking', 'parking'],
  ['/api/portal/signing', 'signing'], ['/api/private-booking-enquiry', 'privateHire'],
  ['/api/private-bookings', 'privateHire'], ['/api/public/private-booking', 'privateHire'],
  ['/api/recruitment', 'recruitment'], ['/api/rota', 'rota'], ['/api/settings/table-bookings', 'tableBookings'],
  ['/api/short-links', 'shortLinks'], ['/api/sign', 'signing'], ['/api/table-bookings', 'tableBookings'],
  ['/api/table-bookings/leads/opt-out', null], ['/api/till/alerts', 'messaging'],
  ['/api/till/bill-payments', 'payments'], ['/api/till/cashups', 'finance'],
  ['/api/till/foh', 'tableBookings'], ['/api/till/foh/event-bookings', 'events'],
  ['/api/till/foh/vouchers', 'vouchers'], ['/api/till/foh/vouchers/find', null],
  ['/api/till/purchase-orders', 'messaging'], ['/api/till/report-emails', 'messaging'],
  ['/api/till/staff', 'timeclock'], ['/api/vouchers', 'vouchers'],
]

/**
 * Scheduled jobs, by the folder name under /api/cron. A job with no module always runs.
 * `invoice-paypal-reconciliation` is not here: private hire invoices can still be paid in this
 * app (SW-20), so it narrows itself instead. `invoice-reminders` is here because the automatic
 * chaser never covers private hire.
 */
export const CRON_MODULES: Readonly<Record<string, HandoverModule>> = {
  'apply-customer-labels': 'customers', 'backfill-marketing-links': 'marketing',
  'birthday-reminders': 'employees', 'checklists-generate': 'checklists',
  'checklists-retention': 'checklists', 'christmas-follow-ups': 'tableBookings',
  'communications-retention': 'messaging', 'employee-invite-chase': 'employees',
  'employee-separations': 'employees', 'engagement-scoring': 'customers',
  'event-booking-holds': 'events', 'event-checklist-reminders': 'events',
  'event-guest-details-reminders': 'events', 'event-guest-engagement': 'events',
  'event-payment-reminders': 'events', 'event-paypal-reconciliation': 'events',
  'generate-slots': 'tableBookings', 'invoice-reminders': 'invoicing', 'maintenance-photo-cleanup': 'maintenance',
  'manager-weekly-report': 'finance', 'marketing-campaigns': 'marketing',
  'oj-projects-billing': 'orangeJelly', 'oj-projects-billing-reminders': 'orangeJelly',
  'oj-projects-retainer-projects': 'orangeJelly', 'parking-notifications': 'parking',
  'parking-paypal-reconciliation': 'parking', 'paypal-deposit-reconciliation': 'privateHire',
  'payroll-periods': 'payroll', 'preorder-reminders': 'tableBookings', 'preorder-reports': 'tableBookings',
  'private-booking-monitor': 'privateHire', 'private-bookings-expire-holds': 'privateHire',
  'pub-ops-calendar-note-sync': 'events', 'pub-ops-event-calendar-sync': 'events',
  'receipts-sweep': 'receipts', 'reconcile-sms': 'messaging', 'recruitment-ai-sweep': 'recruitment',
  'recruitment-calendar-retry': 'recruitment', 'recruitment-reminders': 'recruitment',
  'recruitment-retention': 'recruitment', 'recurring-invoices': 'invoicing',
  'right-to-work-daily': 'employees', 'rota-auto-close': 'rota', 'rota-shift-acceptance': 'rota',
  'rota-staff-email': 'rota', 'rota-unfilled-urgent': 'rota', 'signing-reminders': 'signing',
  'staff-documents-daily': 'employees', 'staff-handbook-annual': 'employees',
  'table-booking-confirm': 'tableBookings', 'table-booking-confirm-nudge': 'tableBookings',
  'table-booking-deposit-timeout': 'tableBookings', 'table-booking-no-shows': 'tableBookings',
  'table-booking-paypal-reconciliation': 'tableBookings', 'table-booking-watch': 'tableBookings',
  'training-daily': 'portal', 'vouchers-lifecycle': 'vouchers', 'website-refusals-summary': 'tableBookings',
}

function matchPath(rules: readonly PathRule[], path: string): HandoverModule | null {
  let best: PathRule | null = null
  for (const rule of rules) {
    if ((path === rule[0] || path.startsWith(`${rule[0]}/`)) && (!best || rule[0].length > best[0].length)) best = rule
  }
  return best ? best[1] : null
}

/**
 * Guest link pages that take a write, by the segment after `/g/<token>/`. `email-capture` is left
 * out: it records consent choices, which must always be accepted.
 */
const GUEST_PAGE_MODULES: Readonly<Record<string, HandoverModule>> = {
  'christmas-choice': 'tableBookings', 'confirm-booking': 'tableBookings', 'event-payment': 'events',
  'manage-booking': 'events', 'no-show-follow-up': 'tableBookings', 'private-feedback': 'privateHire',
  'sunday-preorder': 'tableBookings', 'table-manage': 'tableBookings', 'table-payment': 'tableBookings',
  'waitlist-offer': 'events',
}

export function guestPageModule(path: string): HandoverModule | null {
  const [root, token, page] = path.split('/').filter(Boolean)
  return root === 'g' && token && page ? GUEST_PAGE_MODULES[page] ?? null : null
}

/** API paths only staff and the till call. Every other one can be answering a guest. */
const STAFF_API = ['/api/boh', '/api/foh', '/api/menu', '/api/menu-management', '/api/rota', '/api/settings', '/api/till', '/api/vouchers']

export const isStaffApi = (path: string): boolean =>
  STAFF_API.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))

export const screenModule = (path: string): HandoverModule | null => matchPath(SCREEN_PATHS, path)
export const apiWriteModule = (path: string): HandoverModule | null => matchPath(API_PATHS, path)
export const cronModule = (path: string): HandoverModule | null =>
  path.startsWith('/api/cron/') ? CRON_MODULES[path.slice('/api/cron/'.length).split('/')[0]] ?? null : null

/**
 * Permission names to modules, for the check inside the permission service. `invoices` and
 * `settings` are missing on purpose: private hire invoices stay writable (SW-20) and settings
 * belong to many modules, so those server actions call the check themselves.
 */
export const PERMISSION_MODULES: Readonly<Record<string, HandoverModule>> = {
  cashing_up: 'finance', checklists: 'checklists', customers: 'customers', employees: 'employees',
  events: 'events', expenses: 'receipts', feedback: 'feedback', leave: 'rota', marketing: 'marketing',
  menu_management: 'menu', messages: 'messaging', mgd: 'finance', mileage: 'finance',
  oj_projects: 'orangeJelly', parking: 'parking', payroll: 'payroll', private_bookings: 'privateHire',
  receipts: 'receipts', recruitment: 'recruitment', roles: 'access', rota: 'rota',
  short_links: 'shortLinks', table_bookings: 'tableBookings', timeclock: 'timeclock',
  training: 'portal', users: 'access', vouchers: 'vouchers',
}

/** Permissions that only read. Every other permission is a change. */
export const READ_PERMISSIONS: ReadonlySet<string> = new Set([
  'view', 'view_documents', 'view_pricing', 'export', 'view_consent_audit', 'export_consent_audit',
])

/** Server action files (names as in the MCP manifest) to the module whose records they write. */
export const ACTION_FILE_MODULES: Readonly<Record<string, HandoverModule>> = Object.fromEntries(
  (Object.entries({
    access: 'rbac',
    checklists: 'checklists checklists-admin checklists-spotcheck checklists-todos',
    customers: 'booking-contact-email customer-labels customer-merge customerEmailActions customerSmsActions customers emailSuppressionActions',
    employees: 'employee-birthdays employeeActions employeeExport employeeInvite employeeRehire employeeSeparation right-to-work-settings signing-staff signing-deductions till-staff-access',
    events: 'calendar-notes event-attendees event-booker-texts event-booking-delete event-booking-payments event-booking-tickets event-booking-transfer event-bookings-staff event-categories event-check-in event-checklist event-content event-image-variants event-images event-lifecycle event-marketing-links event-outcomes event-payment-exceptions event-rebook event-series event-series-images event-ticket-settings eventTicketTypes events performer-submissions',
    feedback: 'feedback',
    finance: 'budgets cashing-up cashing-up-import insights mgd mileage pnl',
    hours: 'business-hours',
    invoicing: 'email invoice-reminders invoicePayPalActions invoices quotes recurring-invoices vendor-contacts vendors',
    maintenance: 'maintenance maintenance-areas maintenance-photos',
    marketing: 'bulk-messages email-capture marketing-campaigns marketing-contacts sms sms-bulk-direct',
    menu: 'ai-menu-parsing menu-management menu-settings',
    messaging: 'communications diagnose-messages import-messages job-queue messageActions messagesActions table-booking-messages',
    orangeJelly: 'oj-projects/client-statement oj-projects/clients oj-projects/entries oj-projects/invoice-reissue oj-projects/project-contacts oj-projects/projects oj-projects/recurring-charges oj-projects/vendor-settings oj-projects/work-types signing-commercial',
    parking: 'parking',
    payroll: 'pay-bands payroll',
    portal: 'training training-courses training-portal training-settings',
    privateHire: 'kitchen-load portalPayPalActions privateBookingActions privateBookingExtras privateBookingInvoice privateBookingReceipt privateBookingWorkflow refundActions signing-bookings',
    receipts: 'expenses receipt-ai receipt-rules receipt-vendors receipts',
    recruitment: 'recruitment signing-recruitment',
    rota: 'calendar-links leave rota rota-reassign rota-settings rota-templates',
    shortLinks: 'short-links',
    signing: 'signing signing-upload-manage signing-upload-send signing-upload-signature signing-uploads',
    tableBookings: 'christmas-follow-ups',
    timeclock: 'timeclock',
    vouchers: 'voucher-slips vouchers',
  }) as Array<[HandoverModule, string]>).flatMap(([module, files]) => files.split(' ').map((file) => [file, module])),
)

/**
 * Write actions that stay allowed however the switches are set, each with why. Named by file, or
 * by `file.export`.
 */
export const ALWAYS_ALLOWED_ACTIONS: Readonly<Record<string, string>> = {
  audit: 'The audit log must go on being written.',
  auth: 'Signing in and out.',
  onboardingSignOut: 'Signing out.',
  profile: 'A person\'s own sign-in details; accounts are copied across (SW-8).',
  gdpr: 'A data request from a person has to be met wherever the record is.',
  backgroundJobs: 'Operational queue screen; the queue itself is stopped with messaging.',
  cronJobs: 'Runs a scheduled job, which is checked on its own path.',
  attachmentCategories: 'Employee file categories and nothing a moved module owns.',
  'site-settings': 'Settings that are not moved by any one module.',
}

/**
 * Actions the MCP manifest marks as writes that change no record a person keeps: they read,
 * export, preview or check, and stay allowed so moved screens still work.
 */
export const READ_ACTIONS: ReadonlySet<string> = new Set([
  'calendar-notes.canViewCalendarNotes', 'customerSmsActions.exportCustomerConsentAudit',
  'email-capture.previewEmailCaptureSend', 'employeeActions.getAttachmentSignedUrl',
  'employeeActions.getRightToWorkPhotoUrl', 'employeeExport.exportEmployees',
  'employeeInvite.checkPreferredNameAvailability', 'employeeInvite.validateInviteToken',
  'maintenance.currentUserCanUseMaintenance', 'marketing-campaigns.lintMarketingCampaignContent',
  'marketing-contacts.exportBusinessContacts', 'mileage.exportMileageListCsv',
  'mileage.getRatePreviewContext', 'mileage.getTripStats', 'payroll.getPayrollMonthData',
  'privateBookingInvoice.currentUserCanInvoicePrivateBookings', 'rbac.checkUserPermission',
  'receipt-rules.testReceiptRules', 'receipts.currentUserCanGovernReceiptRules',
  'receipts.getReceiptVendorDetail', 'receipts.getReceiptVendorMonthTransactions',
  'recruitment.exportRecruitmentApplicationsCsvAction', 'training-portal.getMyTraining',
  'training.getEmployeeTraining',
])
