'use server'

import { createAdminClient } from '@/lib/supabase/admin';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import type { PostgrestError } from '@supabase/supabase-js';
import type { ActionFormState, NoteFormState, AttachmentFormState, DeleteState } from '@/types/actions';
import { getConstraintErrorMessage, isPostgrestError } from '@/lib/dbErrorHandler';
import { MAX_FILE_SIZE } from '@/lib/constants';
import { logAuditEvent } from '@/app/actions/audit';
import { getCurrentUser } from '@/lib/audit-helpers';
import { checkUserPermission } from './rbac';
import { sendEmail } from '@/lib/email/emailService';
import { formatDateInLondon } from '@/lib/dateUtils';
import { hashTimeclockPin, isValidTimeclockPin } from '@/lib/timeclock/pin';
import { displayName, legalName, normalisePreferredName, preferredNameKey, SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name';
import {
  RIGHT_TO_WORK_TYPE_MESSAGE,
  isAllowedRightToWorkType,
  isRightToWorkStoragePath,
  rightToWorkDownloadName,
  rightToWorkStoragePath,
} from '@/lib/employees/document-rules';
import { documentLinkFailedMessage } from '@/lib/employees/document-link-messages';
// Import services and schemas
import {
  EmployeeService,
  EmployeeServiceError,
  LoginLeftMovedError,
  employeeSchema,
  noteSchema,
  addAttachmentSchema,
  deleteAttachmentSchema,
  EmergencyContactSchema,
  FinancialDetailsSchema,
  HealthRecordSchema,
  CurrentHealthRecordSchema,
  RightToWorkSchema,
  ONBOARDING_CHECKLIST_FIELDS,
  ONBOARDING_FIELD_CONFIG,
  OnboardingChecklistField
	} from '@/services/employees';
import { getErrorMessage } from '@/lib/errors';
import { KEYHOLDER_UNDER_18_MESSAGE } from '@/lib/signing/keyholder';
import { computeAgeAt } from '@/lib/worker-agreement';
import { getTodayIsoDate } from '@/lib/dateUtils';
import type { NewEmployeeSetupInput } from '@/lib/employees/new-employee-setup';

const EMPLOYEE_ATTACHMENTS_BUCKET_NAME = 'employee-attachments';

/**
 * getConstraintErrorMessage, plus the employee constraint it does not know: a status change
 * that leaves separation details behind. Without it that save read "Invalid data provided".
 */
function employeeConstraintMessage(error: PostgrestError): string {
  if (error.code === '23514' && String(error.message ?? '').includes('employees_separation_shift_policy_check')) {
    return 'This employee is part-way through a separation, so their status cannot be changed here. Use Cancel Separation on the employee page to bring them back to Active.';
  }
  return getConstraintErrorMessage(error);
}

/**
 * True when the database refused the data itself: a constraint (class 23) or a bad value (class
 * 22). Anything else with a code, such as a dropped connection (code ''), a timeout or a PostgREST
 * fault, is not the person's input, and used to tell them "Invalid data provided".
 */
function isDataRejection(error: unknown): error is PostgrestError {
  return isPostgrestError(error) && /^2[23]/.test(String(error.code ?? ''));
}

/**
 * The message a failed employee save shows. A service refusal is written for the person saving
 * and is shown as it is; it used to arrive as "Database error". Data the database refused is
 * mapped to plain words; anything else is a fault, so it gets the fallback.
 */
function employeeActionErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof EmployeeServiceError) return error.message;
  if (isDataRejection(error)) return employeeConstraintMessage(error);
  return fallback;
}

/**
 * An error laid out field by field for the server log, so a Postgres error does not log as {}.
 * `details` is left out: a duplicate email there reads "Key (email_address)=(...) already exists."
 */
function errorFields(error: unknown): Record<string, unknown> {
  if (error && typeof error === 'object') {
    const { name, code, message, hint } = error as Record<string, unknown>;
    return { name, code, message, hint };
  }
  return { message: String(error) };
}


// Sensitive fields stored in separate tables (employee_financial_details,
// employee_health_records). Stripped here as defence-in-depth: they should
// never appear on an employees.* row, but guard against future schema drift.
const SENSITIVE_EMPLOYEE_FIELDS = new Set([
  'ni_number', 'bank_account_number', 'bank_sort_code', 'bank_name', 'payee_name', 'branch_address',
  'doctor_name', 'doctor_address', 'allergies', 'absence_or_treatment_details',
  'illness_history', 'recent_treatment', 'has_diabetes', 'has_epilepsy',
  'has_skin_condition', 'has_depressive_illness', 'has_bowel_problems',
  'has_ear_problems', 'is_registered_disabled', 'disability_reg_number',
  'disability_reg_expiry_date', 'disability_details', 'work_safety_notes',
]);

function sanitiseEmployeeForAudit(employee: Record<string, unknown>): Record<string, unknown> {
  const sanitised: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(employee)) {
    if (!SENSITIVE_EMPLOYEE_FIELDS.has(key)) {
      sanitised[key] = value;
    }
  }
  return sanitised;
}
const EMPLOYEE_DOCUMENT_EMAIL_COMPANY = process.env.COMPANY_LEGAL_NAME || 'Orange Jelly Limited';
const EMPLOYEE_DOCUMENT_EMAIL_SENDER = process.env.DOCUMENT_EMAIL_SENDER || 'Peter Pitcher';

function buildEmployeeDocumentEmail(params: {
  employeeName: string;
  documentName: string;
  categoryName: string;
  sentDate: Date;
}) {
  const sentDate = formatDateInLondon(params.sentDate, {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });

  const subject = `New document from ${EMPLOYEE_DOCUMENT_EMAIL_COMPANY}`;
  const text = `Hi ${params.employeeName},\n\n` +
    `You have received a new document from ${EMPLOYEE_DOCUMENT_EMAIL_COMPANY}.\n\n` +
    `Document: ${params.documentName}\n` +
    `Category: ${params.categoryName}\n` +
    `Date: ${sentDate}\n\n` +
    `Please save this document for your employment and tax records.\n\n` +
    `If you were not expecting this document or believe you received it in error, please contact us immediately and delete the attachment.\n\n` +
    `This email and any attachments contain confidential and personal information intended only for the named recipient. If you are not the intended recipient, please do not disclose, copy, distribute, or use the information in any way.\n\n` +
    `Thanks,\n${EMPLOYEE_DOCUMENT_EMAIL_SENDER}\n${EMPLOYEE_DOCUMENT_EMAIL_COMPANY}`;

  return { subject, text };
}

async function normaliseToBuffer(data: unknown): Promise<Buffer> {
  if (!data) {
    return Buffer.from('');
  }

  if (Buffer.isBuffer(data)) {
    return data;
  }

  if (data instanceof Uint8Array) {
    return Buffer.from(data);
  }

  if (typeof (data as any).arrayBuffer === 'function') {
    const arrayBuffer = await (data as Blob).arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  return Buffer.from(String(data));
}

/**
 * What happened to the email an attachment category can send on upload. The upload screen
 * shows it: a failed email used to reach only the server log while the page said the upload
 * had gone fine, so nobody knew the employee never got their payslip or contract.
 *
 * 'uncertain' is its own outcome: the email service was asked and never answered, so the email
 * may well have arrived. Staff are told to check before sending it again, never that it failed.
 */
type AttachmentEmailOutcome =
  | { status: 'not_required' }
  | { status: 'sent'; recipient: string }
  | { status: 'failed'; reason: string }
  | { status: 'uncertain' };

/** Why the email did not go, in words for the person uploading. Never the provider's own text. */
function attachmentEmailFailureReason(code: string | undefined): string {
  switch (code) {
    case 'email_suspended':
      return 'email sending is switched off at the moment';
    case 'recipient_suppressed':
      return 'emails to their address are blocked after an earlier bounce or complaint, so check the address on their record';
    default:
      return 'the email service did not accept it';
  }
}

async function maybeSendEmployeeAttachmentEmail(params: {
  adminClient: ReturnType<typeof createAdminClient>;
  employeeId: string;
  categoryId: string;
  storagePath: string;
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
}): Promise<AttachmentEmailOutcome> {
  const { adminClient, employeeId, categoryId, storagePath, fileName, mimeType, fileSizeBytes } = params;

  const { data: category, error: categoryError } = await adminClient
    .from('attachment_categories')
    .select('category_name, email_on_upload')
    .eq('category_id', categoryId)
    .maybeSingle();

  if (categoryError) {
    console.error('Failed to load attachment category for email:', categoryError);
    return { status: 'failed', reason: 'we could not check whether this category emails the employee' };
  }

  if (!category?.email_on_upload) {
    return { status: 'not_required' };
  }

  const { data: employee, error: employeeError } = await adminClient
    .from('employees')
    .select('first_name, last_name, preferred_name, email_address')
    .eq('employee_id', employeeId)
    .maybeSingle();

  if (employeeError) {
    console.error('Failed to load employee for document email:', employeeError);
    return { status: 'failed', reason: 'their details could not be loaded' };
  }

  if (!employee?.email_address) {
    console.warn('Employee email missing for document email.', { employeeId });
    return { status: 'failed', reason: 'they have no email address on file' };
  }

  const { data: download, error: downloadError } = await adminClient.storage
    .from(EMPLOYEE_ATTACHMENTS_BUCKET_NAME)
    .download(storagePath);

  if (downloadError || !download) {
    console.error('Failed to download attachment for email:', downloadError);
    return { status: 'failed', reason: 'the file could not be attached' };
  }

  const buffer = await normaliseToBuffer(download);
  // Greets the employee themselves, so it uses the name they go by, matching the
  // rota and leave emails. The document attached to it is unaffected: paperwork
  // still carries the legal name.
  const employeeName = displayName(employee, 'there');
  const { subject, text } = buildEmployeeDocumentEmail({
    employeeName,
    documentName: fileName,
    categoryName: category.category_name ?? 'Document',
    sentDate: new Date(),
  });

  const emailResult = await sendEmail({
    to: employee.email_address,
    subject,
    text,
    attachments: [
      {
        name: fileName,
        content: buffer,
        contentType: mimeType || 'application/octet-stream',
      }
    ]
  });

  // The email has gone (or not) by now, so a failed audit write must not change what the
  // person uploading is told about it.
  try {
    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: emailResult.success ? 'email_sent' : 'email_failed',
      resource_type: 'employee_attachment',
      resource_id: storagePath,
      operation_status: emailResult.success ? 'success' : 'failure',
      error_message: emailResult.success ? undefined : emailResult.error,
      additional_info: {
        employee_id: employeeId,
        recipient: employee.email_address,
        category_id: categoryId,
        category_name: category.category_name,
        file_name: fileName,
        file_size_bytes: fileSizeBytes,
        mime_type: mimeType,
        ...(emailResult.uncertain ? { send_outcome_uncertain: true } : {}),
      }
    });
  } catch (auditError) {
    console.error('Failed to audit employee attachment email:', auditError);
  }

  if (emailResult.success) {
    return { status: 'sent', recipient: employee.email_address };
  }
  // The provider's own text goes to the log and the audit row above, never into the toast.
  console.error('[employee attachment] Email send failed:', {
    code: emailResult.code,
    uncertain: emailResult.uncertain === true,
    error: emailResult.error,
  });
  if (emailResult.uncertain) {
    return { status: 'uncertain' };
  }
  return { status: 'failed', reason: attachmentEmailFailureReason(emailResult.code) };
}

// Helper to clean form data (moved from original actions)
function cleanFormDataForEmployee(formData: FormData, includeFiles = false) {
  const formDataEntries = Object.fromEntries(formData.entries());
  const cleanedData = Object.entries(formDataEntries).reduce((acc, [key, value]) => {
    // Convert empty strings to null for optional fields
    if (value === '' && [
      'date_of_birth',
      'guardian_name',
      'guardian_email',
      'address',
      'post_code',
      'phone_number',
      'mobile_number',
      'first_shift_date',
      'uniform_preference',
      'employment_end_date',
      'ni_number',
      'bank_account_number',
      'bank_sort_code',
      'bank_name',
      'payee_name',
      'branch_address',
      'doctor_name',
      'doctor_address',
      'allergies',
      'absence_or_treatment_details',
      'illness_history',
      'recent_treatment',
      'disability_reg_number',
      'disability_reg_expiry_date',
      'disability_details',
      'relationship',
      'document_reference',
      'document_details',
      'document_expiry_date',
      'follow_up_date',
      'check_method'
      // Not note_text: a blank note must stay a string so noteSchema can say it is empty.
    ].includes(key)) {
      acc[key] = null;
    } else if (key === 'document_photo' && !includeFiles) {
        // Skip file if not explicitly asked
    } else if ([
      'has_diabetes',
      'has_epilepsy',
      'has_skin_condition',
      'has_depressive_illness',
      'has_bowel_problems',
      'has_ear_problems',
      'is_registered_disabled',
      'has_allergies',
      'had_absence_over_2_weeks_last_3_years',
      'had_outpatient_treatment_over_3_months_last_3_years',
      'keyholder_status'
    ].includes(key)) {
        acc[key] = value === 'on' || value === 'true'; // Convert checkbox to boolean
    } else {
      acc[key] = value;
    }
    return acc;
  }, {} as Record<string, any>);
  return cleanedData;
}


// Preferred name is deliberately not part of employeeSchema: that schema is shared
// with EmployeeService and with the create_employee_transaction RPC payload, both of
// which have a fixed shape. It is read, checked and written here instead, in the same
// style as the timeclock PIN below.

/**
 * Who, if anyone, already answers to this preferred name.
 *
 * The real guard is the partial unique index employees_preferred_name_active_unique.
 * This look-up exists only so a manager gets told who has the name rather than a raw
 * Postgres error. Matching happens in JS on the normalised key so it lines up exactly
 * with the index (lower(btrim(...))) and so a name containing % or _ is not treated as
 * an ilike wildcard.
 */
async function findActivePreferredNameHolder(
  preferredName: string,
  excludeEmployeeId?: string
): Promise<string | null> {
  const key = preferredNameKey(preferredName);
  if (!key) return null;

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from('employees')
    .select('employee_id, first_name, last_name, preferred_name')
    // Same scope as the unique index: anyone still on a picker must be tellable
    // apart, and staff working their notice are still on every one of them.
    .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
    .not('preferred_name', 'is', null);

  if (error) {
    // Never block a save because the friendly check failed. The unique index still
    // catches a genuine clash, and isPreferredNameClash() turns that into a message.
    console.error('Preferred name clash check failed:', error);
    return null;
  }

  type PreferredNameRow = {
    employee_id: string;
    first_name: string | null;
    last_name: string | null;
    preferred_name: string | null;
  };

  const clash = ((data ?? []) as PreferredNameRow[]).find((row) =>
    row.employee_id !== excludeEmployeeId && preferredNameKey(row.preferred_name) === key
  );

  return clash ? legalName(clash) : null;
}

function preferredNameClashMessage(preferredName: string, holderLegalName: string | null): string {
  const who = holderLegalName ? ` (${holderLegalName})` : '';
  return `Another current employee${who} already goes by "${preferredName}". Please choose a different preferred name.`;
}

/** A 23505 raised by the preferred-name index, as opposed to any other unique violation. */
function isPreferredNameClash(error: unknown): boolean {
  return isPostgrestError(error)
    && error.code === '23505'
    && String(error.message ?? '').includes('employees_preferred_name_active_unique');
}

/** True when a date of birth is known and the person is under 18 today (London). */
function isKnownUnder18(dateOfBirth: string | null | undefined): boolean {
  const age = computeAgeAt(dateOfBirth ?? null, getTodayIsoDate());
  return age !== null && age < 18;
}

// Employee Actions
export async function addEmployee(prevState: ActionFormState, formData: FormData): Promise<ActionFormState> {
    const hasPermission = await checkUserPermission('employees', 'create');
    if (!hasPermission) {
        return { type: 'error', message: 'Insufficient permissions to create employees.' };
    }

    const result = await createEmployeeFromForm(formData);
    if (result?.type === 'success') revalidatePath('/employees');
    return result;
}

/**
 * The body of addEmployee, without the permission check or the revalidate, so the New Employee
 * setup (createEmployeeWithSetup) can create the record inside its own single check. Not exported:
 * every caller must have checked employees create first.
 */
async function createEmployeeFromForm(formData: FormData): Promise<ActionFormState> {
    const cleanedData = cleanFormDataForEmployee(formData);

    const financialFields = ['ni_number', 'payee_name', 'bank_name', 'bank_sort_code', 'bank_account_number', 'branch_address'];
    // The shorter health form. work_safety_notes is not here: create_employee_transaction has a
    // fixed payload, so it is written after the employee exists (below).
    const healthFields = ['allergies', 'has_allergies'];

    const employeeMainData: Record<string, any> = {};
    const financialData: Record<string, any> = {};
    const healthData: Record<string, any> = {};
    const workSafetyNotes = typeof cleanedData.work_safety_notes === 'string' ? cleanedData.work_safety_notes.trim() : '';

    Object.entries(cleanedData).forEach(([key, value]) => {
      if (key === 'work_safety_notes') {
        // Held aside above.
      } else if (financialFields.includes(key)) {
        financialData[key] = value;
      } else if (healthFields.includes(key)) {
        healthData[key] = value;
      } else {
        employeeMainData[key] = value;
      }
    });

    const result = employeeSchema.safeParse(employeeMainData);

    if (!result.success) {
        console.error('Validation errors:', result.error.flatten());
        return { type: 'error', message: 'Invalid form data.', errors: result.error.flatten().fieldErrors };
    }

    // Bank and health answers go through the same schemas as the staff edit forms. They used to
    // be passed to the database as typed, so an NI number with spaces in it was stored, and the
    // next edit of that record was refused for a value nobody had changed.
    const hasFinancialData = Object.values(financialData).some((value) => value !== null && value !== undefined);
    const financialResult = FinancialDetailsSchema.omit({ employee_id: true }).safeParse(financialData);
    if (!financialResult.success) {
        return { type: 'error', message: 'Please check the bank details.', errors: financialResult.error.flatten().fieldErrors };
    }

    // Decided before the clearing below, which adds keys: a form that sent no health answers
    // must not create an empty health record.
    const hasHealthData = Object.keys(healthData).length > 0;
    if (hasHealthData && !healthData.has_allergies) {
        // Unticking "any allergies" hides the box, so its old text goes with it.
        healthData.allergies = null;
    }
    // Partial: the service fills any question not sent with "no", as it always has.
    const healthResult = HealthRecordSchema.omit({ employee_id: true }).partial().safeParse(healthData);
    if (!healthResult.success) {
        return { type: 'error', message: 'Please check the health details.', errors: healthResult.error.flatten().fieldErrors };
    }

    // Refused before anything is saved: a new keyholder must be 18 or over.
    const makesKeyholder = result.data.keyholder_status === true;
    if (makesKeyholder && isKnownUnder18(result.data.date_of_birth)) {
        return {
            type: 'error',
            message: KEYHOLDER_UNDER_18_MESSAGE,
            errors: { keyholder_status: [KEYHOLDER_UNDER_18_MESSAGE] }
        };
    }

    const preferredName = normalisePreferredName(formData.get('preferred_name') as string | null);

    // Checked before the employee is created so a clash costs nothing. Once the row
    // exists we cannot un-create it just because the nickname was taken.
    if (preferredName) {
        const holder = await findActivePreferredNameHolder(preferredName);
        if (holder) {
            return {
                type: 'error',
                message: preferredNameClashMessage(preferredName, holder),
                errors: { preferred_name: ['Already in use by another current employee.'] }
            };
        }
    }

    const userInfo = await getCurrentUser();

    try {
      const newEmployee = await EmployeeService.createEmployee({
        ...result.data,
        financial: hasFinancialData ? financialResult.data : undefined,
        health: hasHealthData ? healthResult.data : undefined,
      });

      // Written after creation because create_employee_transaction takes a fixed
      // payload. Only a race with another save can fail here (the check above already
      // ran), so keep the employee and tell the manager to set the name again rather
      // than losing the whole record.
      let preferredNameWarning: string | null = null;
      if (preferredName) {
          const adminClient = createAdminClient();
          const { error: preferredNameError } = await adminClient
              .from('employees')
              .update({ preferred_name: preferredName } as any)
              .eq('employee_id', newEmployee.employee_id);

          if (preferredNameError) {
              console.error('Failed to save preferred name for new employee:', preferredNameError);
              preferredNameWarning = isPreferredNameClash(preferredNameError)
                  ? preferredNameClashMessage(preferredName, null)
                  : 'The preferred name could not be saved. Please set it from the employee record.';
          }
      }

      // The one open health question, written after creation for the same reason. The employee is
      // saved either way: a failure is a warning, never an error.
      let workSafetyNotesWarning: string | null = null;
      if (workSafetyNotes) {
          const { error: notesError } = await createAdminClient()
              .from('employee_health_records')
              .upsert({ employee_id: newEmployee.employee_id, work_safety_notes: workSafetyNotes }, { onConflict: 'employee_id' });
          if (notesError) {
              console.error('Failed to save work safety notes for new employee:', notesError);
              workSafetyNotesWarning = 'The answer about staying safe at work could not be saved. Add it from the Health tab.';
          }
      }

      await logAuditEvent({
          ...(userInfo.user_id && { user_id: userInfo.user_id }),
          ...(userInfo.user_email && { user_email: userInfo.user_email }),
          operation_type: 'create',
          resource_type: 'employee',
          resource_id: newEmployee.employee_id,
          operation_status: 'success',
          new_values: sanitiseEmployeeForAudit(newEmployee as Record<string, unknown>),
          additional_info: {
              employee_name: `${newEmployee.first_name} ${newEmployee.last_name}`,
              job_title: newEmployee.job_title,
              status: newEmployee.status,
              has_financial_details: Object.values(financialData).some(val => val !== null),
              has_health_record: Object.values(healthData).some(val => val !== null),
              preferred_name_set: Boolean(preferredName) && !preferredNameWarning
          }
      });

      const followUps = [
          ...(preferredNameWarning ? [`Preferred name: ${preferredNameWarning}`] : []),
          ...(workSafetyNotesWarning ? [`Health: ${workSafetyNotesWarning}`] : []),
      ];
      return {
          type: 'success',
          message: preferredNameWarning ? `Employee created successfully. ${preferredNameWarning}` : 'Employee created successfully.',
          employeeId: newEmployee.employee_id,
          ...(followUps.length > 0 ? { warning: true, followUpError: followUps.join(' ') } : {}),
      };
    } catch (error: unknown) {
        // The error's own text used to be the fallback, so a non-database fault showed as raw
        // text. It stays in the server log.
        console.error('Error adding employee:', errorFields(error));
        const message = employeeActionErrorMessage(error, 'The employee could not be added. Please try again.');
        await logAuditEvent({
            ...(userInfo.user_id && { user_id: userInfo.user_id }),
            ...(userInfo.user_email && { user_email: userInfo.user_email }),
            operation_type: 'create',
            resource_type: 'employee',
            operation_status: 'failure',
            error_message: message,
            new_values: result.data
        });
        return { type: 'error', message };
    }
}

export async function updateEmployee(prevState: ActionFormState, formData: FormData): Promise<ActionFormState> {
    const hasPermission = await checkUserPermission('employees', 'edit');
    if (!hasPermission) {
        return { type: 'error', message: 'Insufficient permissions to update employees.' };
    }

    const employeeId = formData.get('employee_id') as string;
    const timeclockPin = String(formData.get('timeclock_pin') ?? '').trim();

    const cleanedData = cleanFormDataForEmployee(formData);
    delete (cleanedData as Record<string, unknown>).timeclock_pin;
    const { employee_id, ...dataToValidate } = cleanedData;

    if (timeclockPin && !isValidTimeclockPin(timeclockPin)) {
        return {
            type: 'error',
            message: 'Invalid data provided. Please check your input and try again.',
            errors: { timeclock_pin: ['Timeclock PIN must be exactly 4 digits.'] }
        };
    }

    const result = employeeSchema.safeParse(dataToValidate);

    if (!result.success) {
        console.error('Validation errors:', result.error.flatten());
        return { type: 'error', message: 'Invalid data provided. Please check your input and try again.', errors: result.error.flatten().fieldErrors };
    }

    // Only touch preferred_name when the form actually carried the field. Forms that
    // do not render it (and any other caller of this action) must not silently wipe a
    // name someone is already known by.
    const preferredNameSubmitted = formData.has('preferred_name');
    const preferredName = preferredNameSubmitted
        ? normalisePreferredName(formData.get('preferred_name') as string | null)
        : null;

    // Checked before anything is written so a clash leaves the whole record untouched.
    if (preferredName) {
        const holder = await findActivePreferredNameHolder(preferredName, employeeId);
        if (holder) {
            return {
                type: 'error',
                message: preferredNameClashMessage(preferredName, holder),
                errors: { preferred_name: ['Already in use by another current employee.'] }
            };
        }
    }

    // Ticking keyholder on someone who was not one is refused for under 18 before anything is
    // written. The keyholder agreement is never sent from here: a manager sends it from the
    // Signing tab (owner decision, 12 December 2026). A field the form did not send is no
    // change, not "false".
    if (formData.has('keyholder_status') && result.data.keyholder_status === true) {
        const { data: before, error: beforeError } = await createAdminClient()
            .from('employees')
            .select('keyholder_status, date_of_birth')
            .eq('employee_id', employeeId)
            .maybeSingle();
        if (beforeError) {
            console.error('Could not read the employee before the keyholder check:', beforeError);
            return { type: 'error', message: 'The changes could not be saved. Please try again.' };
        }
        if (before && before.keyholder_status !== true) {
            // The date of birth on the form wins where the form carries one.
            const dateOfBirth = formData.has('date_of_birth') ? result.data.date_of_birth : before.date_of_birth;
            if (isKnownUnder18(dateOfBirth)) {
                return {
                    type: 'error',
                    message: KEYHOLDER_UNDER_18_MESSAGE,
                    errors: { keyholder_status: [KEYHOLDER_UNDER_18_MESSAGE] }
                };
            }
        }
    }

    const userInfo = await getCurrentUser();

    // A login that also opens the management app moves with a new email address only for
    // someone who can manage user roles, or for the person themselves (see login-email.ts). The
    // service has no signed-in user, so the answer is worked out here and passed in.
    const canManageRoles = userInfo.user_id
        ? await checkUserPermission('users', 'manage_roles', userInfo.user_id)
        : false;

    try {
      // preferred_name and the PIN are outside employeeSchema, so they travel as extras in the
      // same write. Separate writes after it could fail and report a save that had happened.
      const { updatedEmployee, oldEmployee, onboardingLinks, loginEmail } = await EmployeeService.updateEmployee(employeeId, result.data, {
          ...(preferredNameSubmitted ? { preferred_name: preferredName } : {}),
          ...(timeclockPin
              ? { timeclock_pin_hash: hashTimeclockPin(timeclockPin), timeclock_pin_updated_at: new Date().toISOString() }
              : {}),
      }, {
          editorUserId: userInfo.user_id ?? null,
          canManageRoles,
      });

      const changedFields: string[] = [];
      if (oldEmployee) {
          Object.keys(updatedEmployee).forEach(key => {
              if ((oldEmployee as any)[key] !== (updatedEmployee as any)[key]) {
                  changedFields.push(key);
              }
          });
      }

      await logAuditEvent({
          ...(userInfo.user_id && { user_id: userInfo.user_id }),
          ...(userInfo.user_email && { user_email: userInfo.user_email }),
          operation_type: 'update',
          resource_type: 'employee',
          resource_id: employeeId,
          operation_status: 'success',
          old_values: sanitiseEmployeeForAudit(oldEmployee as Record<string, unknown>),
          new_values: sanitiseEmployeeForAudit(updatedEmployee as Record<string, unknown>),
          additional_info: {
              // The PIN hash is stripped from both rows, so the diff cannot see a new PIN.
              fields_changed: [
                  ...changedFields,
                  ...(timeclockPin ? ['timeclock_pin'] : [])
              ],
              ...(onboardingLinks && 'closed' in onboardingLinks ? { onboarding_invite_links_closed: onboardingLinks.closed } : {}),
              ...(onboardingLinks && 'failed' in onboardingLinks ? { onboarding_invite_links_close_failed: true } : {})
          }
      });

      if (timeclockPin) {
          await logAuditEvent({
              ...(userInfo.user_id && { user_id: userInfo.user_id }),
              ...(userInfo.user_email && { user_email: userInfo.user_email }),
              operation_type: 'update_timeclock_pin',
              resource_type: 'employee',
              resource_id: employeeId,
              operation_status: 'success',
              additional_info: { pin_set: true }
          });
      }

      // The login moved with the new email address. Both addresses are kept here and only here:
      // the message below and the server log do not carry them.
      if (loginEmail) {
          await logAuditEvent({
              ...(userInfo.user_id && { user_id: userInfo.user_id }),
              ...(userInfo.user_email && { user_email: userInfo.user_email }),
              operation_type: 'update_login_email',
              resource_type: 'employee',
              resource_id: employeeId,
              operation_status: 'success',
              old_values: { login_email: loginEmail.previous },
              new_values: { login_email: loginEmail.current },
              additional_info: { reason: 'employee_email_changed' }
          });
      }

      revalidatePath(`/employees`);
      revalidatePath(`/employees/${employeeId}`);
      if (onboardingLinks && 'failed' in onboardingLinks) {
          // Saved, so still a success, but shown as a warning: something needs a person.
          return {
              type: 'success',
              warning: true,
              message: `Employee updated and now Active, but their old onboarding link could not be closed. It no longer opens the form, but please tell an administrator.`,
              employeeId,
          };
      }
      const message = onboardingLinks && onboardingLinks.closed > 0
          ? 'Employee updated. They are now Active and their onboarding link has been closed.'
          : onboardingLinks
              ? 'Employee updated. They are now Active.'
              : loginEmail
                  ? 'Employee updated. They now sign in with their new email address.'
                  : 'Employee updated successfully.';
      return {
          type: 'success',
          message,
          employeeId,
      };
    } catch (error: unknown) {
        // A preferred-name clash only reaches here if someone claimed the name between
        // the check above and the write. Say so plainly instead of leaking a 23505.
        const message = isPreferredNameClash(error) && preferredName
            ? preferredNameClashMessage(preferredName, null)
            : employeeActionErrorMessage(error, 'The changes could not be saved. Please try again.');
        await logAuditEvent({
            ...(userInfo.user_id && { user_id: userInfo.user_id }),
            ...(userInfo.user_email && { user_email: userInfo.user_email }),
            operation_type: 'update',
            resource_type: 'employee',
            resource_id: employeeId,
            operation_status: 'failure',
            error_message: message,
            old_values: undefined, // oldEmployee could be large, only log new_values from action
            new_values: result.data
        });
        // The save reported a failure, but the login had already moved and was left on the new
        // address. That move happened, so it gets the same row the success path writes, marked
        // as having no confirmed save. The addresses stay in the audit row, as they do there.
        if (error instanceof LoginLeftMovedError) {
            await logAuditEvent({
                ...(userInfo.user_id && { user_id: userInfo.user_id }),
                ...(userInfo.user_email && { user_email: userInfo.user_email }),
                operation_type: 'update_login_email',
                resource_type: 'employee',
                resource_id: employeeId,
                operation_status: 'success',
                old_values: { login_email: error.loginEmail.previous },
                new_values: { login_email: error.loginEmail.current },
                additional_info: { reason: 'employee_email_changed', record_save_unconfirmed: true }
            });
        }
        return { type: 'error', message };
    }
}

/** A delete that went through can still carry a warning: the login could not be removed. */
export type DeleteEmployeeState = (NonNullable<DeleteState> & { warning?: string }) | null;

export async function deleteEmployee(prevState: DeleteEmployeeState, formData: FormData): Promise<DeleteEmployeeState> {
    const hasPermission = await checkUserPermission('employees', 'delete');
    if (!hasPermission) {
        return { type: 'error', message: 'Insufficient permissions to delete employees.' };
    }

    const employeeId = formData.get('employee_id') as string;
    if (!employeeId) return { type: 'error', message: 'Employee ID is missing.' };

    const userInfo = await getCurrentUser();

    try {
      const { deletedEmployee, loginRemoved } = await EmployeeService.deleteEmployee(employeeId);

      await logAuditEvent({
          ...(userInfo.user_id && { user_id: userInfo.user_id }),
          ...(userInfo.user_email && { user_email: userInfo.user_email }),
          operation_type: 'delete',
          resource_type: 'employee',
          resource_id: employeeId,
          operation_status: 'success',
          old_values: sanitiseEmployeeForAudit(deletedEmployee as Record<string, unknown>),
          additional_info: {
              employee_name: deletedEmployee ? `${deletedEmployee.first_name} ${deletedEmployee.last_name}` : 'Unknown',
              job_title: deletedEmployee?.job_title,
              status: deletedEmployee?.status,
              login_removed: loginRemoved
          }
      });

      revalidatePath('/employees');
      return {
          type: 'success',
          message: 'Employee deleted.',
          ...(loginRemoved ? {} : {
              warning: 'Employee deleted, but their login could not be removed. Their access has been taken away; please ask an administrator to delete the login.'
          })
      };
    } catch (error: unknown) {
        // A reference the pre-check does not know about. Not "Related record not found",
        // which is what the generic mapper says for every foreign key error.
        const message = isPostgrestError(error) && error.code === '23503'
            ? 'Other records still refer to this employee, so they were not deleted.'
            : employeeActionErrorMessage(error, 'The employee could not be deleted. Please try again.');
        await logAuditEvent({
            ...(userInfo.user_id && { user_id: userInfo.user_id }),
            ...(userInfo.user_email && { user_email: userInfo.user_email }),
            operation_type: 'delete',
            resource_type: 'employee',
            resource_id: employeeId,
            operation_status: 'failure',
            error_message: message,
            old_values: undefined // Don't log potentially large old_values on failure
        });
        return { type: 'error', message };
    }
}

// C15 fix: permission check restored (was commented out)
export async function getEmployeeList(): Promise<{ id: string; name: string; }[] | null> {
  const hasPermission = await checkUserPermission('employees', 'view');
  if (!hasPermission) { return null; }

  try {
    return await EmployeeService.getEmployeeList();
  } catch (error) {
    console.error('Error fetching employee list:', error);
    return null;
  }
}

// Note Actions
export async function addEmployeeNote(prevState: NoteFormState, formData: FormData): Promise<NoteFormState> {
    const hasPermission = await checkUserPermission('employees', 'edit');
    if (!hasPermission) {
        return { type: 'error', message: 'Insufficient permissions to add employee notes.' };
    }

    const cleanedData = cleanFormDataForEmployee(formData);
    const result = noteSchema.safeParse(cleanedData);
    if (!result.success) {
        return { type: 'error', message: 'Invalid data', errors: result.error.flatten().fieldErrors };
    }

    const userInfo = await getCurrentUser();
    // The author is always the signed-in user. It used to be taken from the form when one was
    // sent, so a note could be posted under someone else's name.
    const notePayload = {
        ...result.data,
        created_by_user_id: userInfo.user_id ?? null
    };

    try {
      await EmployeeService.addEmployeeNote(notePayload);

      await logAuditEvent({
          ...(userInfo.user_id && { user_id: userInfo.user_id }),
          ...(userInfo.user_email && { user_email: userInfo.user_email }),
          operation_type: 'add_note',
          resource_type: 'employee',
          resource_id: notePayload.employee_id,
          operation_status: 'success',
          additional_info: {
              note_preview: notePayload.note_text.substring(0, 100)
          }
      });

      revalidatePath(`/employees/${notePayload.employee_id}`);
      return { type: 'success', message: 'Note added successfully.' };
    } catch (error: unknown) {
      console.error('Error adding employee note:', errorFields(error));
      await logAuditEvent({
          ...(userInfo.user_id && { user_id: userInfo.user_id }),
          ...(userInfo.user_email && { user_email: userInfo.user_email }),
          operation_type: 'add_note',
          resource_type: 'employee',
          resource_id: notePayload.employee_id,
          operation_status: 'failure',
          error_message: getErrorMessage(error),
          additional_info: {
              source: 'employee_note',
          }
      }).catch(() => {});
      // The database's own text stays in the log and the audit row above.
      return {
          type: 'error',
          message: isPostgrestError(error) && error.code === '23503'
              ? 'This employee no longer exists, so the note was not saved. Refresh the page.'
              : employeeActionErrorMessage(error, 'The note could not be saved. Please try again.'),
      };
    }
}

// Attachment Actions

export async function createRightToWorkDocumentUploadUrl(
  employeeId: string,
  fileName: string,
  fileType: string,
  fileSize: number
): Promise<{ type: 'success'; path: string; token: string } | { type: 'error'; message: string }> {
  // Uploading a scan is a document permission, as attachments are, not plain edit.
  const hasPermission = await checkUserPermission('employees', 'upload_documents')
  if (!hasPermission) {
    return { type: 'error', message: 'Insufficient permissions to upload right to work documents.' }
  }

  const employeeIdResult = z.string().uuid().safeParse(employeeId)
  if (!employeeIdResult.success) {
    return { type: 'error', message: 'Invalid employee ID.' }
  }

  if (!isAllowedRightToWorkType(fileType)) {
    return { type: 'error', message: RIGHT_TO_WORK_TYPE_MESSAGE }
  }

  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    return { type: 'error', message: 'Invalid file size.' }
  }

  if (fileSize >= MAX_FILE_SIZE) {
    return { type: 'error', message: 'File size must be less than 10MB.' }
  }

  const uniqueFileName = rightToWorkStoragePath(employeeId, fileName)

  const adminClient = createAdminClient()
  const { data, error } = await adminClient.storage
    .from(EMPLOYEE_ATTACHMENTS_BUCKET_NAME)
    .createSignedUploadUrl(uniqueFileName, { upsert: false })

  if (error || !data?.token) {
    // Storage's own text goes to the log, never to the person uploading.
    console.error('[employee right to work] Could not create the signed upload link:', {
      name: error?.name,
      status: error?.status,
      statusCode: error?.statusCode,
      message: error?.message,
      hasToken: Boolean(data?.token),
    })
    return { type: 'error', message: 'We could not prepare the upload. Please try again.' }
  }

  return { type: 'success', path: data.path, token: data.token }
}

/** The upload result, with what happened to the category's email when it sends one. */
export type AddAttachmentState = (NonNullable<AttachmentFormState> & { email?: AttachmentEmailOutcome }) | null;

export async function addEmployeeAttachment(
  prevState: AttachmentFormState,
  formData: FormData
): Promise<AddAttachmentState> {
  try {
    const { checkRateLimit } = await import('@/lib/rate-limit-server')
    await checkRateLimit('employee-upload', 10) // 10 uploads per minute
  } catch (error) {
    if (error instanceof Error && getErrorMessage(error).includes('Too many requests')) {
      return { type: 'error', message: 'Too many file uploads. Please try again later.' };
    }
  }

  const hasPermission = await checkUserPermission('employees', 'upload_documents');
  if (!hasPermission) {
    return { type: 'error', message: 'Insufficient permissions to upload employee documents.' };
  }

  const cleanedData = cleanFormDataForEmployee(formData, true); // Pass true to include files
  const result = addAttachmentSchema.safeParse(cleanedData);
  if (!result.success) {
    return { type: 'error', message: "Validation failed.", errors: result.error.flatten().fieldErrors };
  }

  const { employee_id, attachment_file, category_id, description } = result.data;

  let attachment;
  try {
    attachment = await EmployeeService.addEmployeeAttachment(employee_id, attachment_file, category_id, description);
  } catch (error: unknown) {
    console.error('Attachment upload error:', error);
    return { type: 'error', message: 'Failed to upload attachment. Please try again.' };
  }

  try {
    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'add_attachment',
      resource_type: 'employee',
      resource_id: employee_id,
      operation_status: 'success',
      additional_info: {
        file_name: attachment_file.name,
        category: category_id,
        file_size: attachment_file.size,
      }
    });
  } catch (auditError) {
    console.error('Failed to write employee attachment audit event:', auditError);
  }

  // The file is saved whatever happens to the email, so the upload still succeeds, but the
  // person uploading is told plainly when the employee did not get their copy.
  let email: AttachmentEmailOutcome = { status: 'not_required' };
  try {
    if (attachment?.storagePath) {
      email = await maybeSendEmployeeAttachmentEmail({
        adminClient: createAdminClient(),
        employeeId: employee_id,
        categoryId: category_id,
        storagePath: attachment.storagePath,
        fileName: attachment_file.name,
        mimeType: attachment_file.type,
        fileSizeBytes: attachment_file.size,
      });

      if (email.status === 'failed') {
        console.error('Employee attachment email failed:', email.reason);
      }
    }
  } catch (emailError) {
    console.error('Unexpected employee attachment email error:', emailError);
    email = { status: 'failed', reason: 'something went wrong while sending it' };
  }

  revalidatePath(`/employees/${employee_id}`);
  const message = email.status === 'sent'
    ? `Attachment uploaded and emailed to ${email.recipient}.`
    : email.status === 'failed'
      ? `Attachment uploaded, but the email to the employee may not have been sent (${email.reason}). Check with them, or send it another way.`
      : email.status === 'uncertain'
        ? 'Attachment uploaded. We did not hear back from the email service, so the email to the employee may have gone. Check with them before sending it again.'
        : 'Attachment uploaded.';
  return { type: 'success', message, email };
}

/**
 * A short-lived link to an attachment, minted when it is clicked. `download` makes it save the
 * file under its stored name; without it the link opens the file in the browser.
 */
export async function getAttachmentSignedUrl(
  attachmentId: string,
  options: { download?: boolean } = {}
): Promise<{ url: string | null; error: string | null }> {
  const hasPermission = await checkUserPermission('employees', 'view_documents');
  if (!hasPermission) {
    return { url: null, error: 'Insufficient permissions to view employee documents.' };
  }

  try {
    // Look up the attachment record to get the verified storage path from the DB
    const supabase = createAdminClient();
    const { data: attachment, error: fetchError } = await supabase
      .from('employee_attachments')
      .select('storage_path, employee_id, file_name')
      .eq('attachment_id', attachmentId)
      .single();

    if (fetchError || !attachment) {
      return { url: null, error: 'Attachment not found.' };
    }

    const url = await EmployeeService.getAttachmentSignedUrl(
      attachment.storage_path,
      options.download ? (attachment.file_name || 'download') : undefined
    );
    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: options.download ? 'download' : 'view',
      resource_type: 'employee_attachment',
      resource_id: attachmentId,
      operation_status: 'success',
      additional_info: {
        storage_path: attachment.storage_path,
        employee_id: attachment.employee_id,
      }
    });
    return { url, error: null };
  } catch (error: unknown) {
    // Storage's own text (for example "Object not found") goes to the log, not the toast.
    console.error('Error creating signed URL:', error);
    return { url: null, error: documentLinkFailedMessage(options.download) };
  }
}

export async function deleteEmployeeAttachment(prevState: DeleteState, formData: FormData): Promise<DeleteState> {
    const hasPermission = await checkUserPermission('employees', 'delete_documents');
    if (!hasPermission) {
        return { type: 'error', message: 'Insufficient permissions to delete employee documents.' };
    }

    const cleanedData = cleanFormDataForEmployee(formData);
    const result = deleteAttachmentSchema.safeParse(cleanedData);
    if(!result.success){
        return { type: 'error', message: 'Invalid IDs provided.', errors: result.error.flatten().fieldErrors };
    }

    const { employee_id, attachment_id } = result.data;

    try {
      const deletedAttachment = await EmployeeService.deleteEmployeeAttachment(attachment_id, employee_id);

      const userInfo = await getCurrentUser();
      await logAuditEvent({
          ...(userInfo.user_id && { user_id: userInfo.user_id }),
          ...(userInfo.user_email && { user_email: userInfo.user_email }),
          operation_type: 'delete_attachment',
          resource_type: 'employee',
          resource_id: employee_id,
          operation_status: 'success',
          additional_info: {
              file_name: deletedAttachment.file_name || 'Unknown',
              storage_path: deletedAttachment.storage_path
          }
      });

      revalidatePath(`/employees/${employee_id}`);
      return { type: 'success', message: 'Attachment deleted successfully.' };
    } catch (error: unknown) {
      console.error('Error deleting employee attachment:', error);
      return { type: 'error', message: 'Failed to delete attachment. Please try again.' };
    }
}

export async function addEmergencyContact(
  prevState: ActionFormState | null,
  formData: FormData
): Promise<ActionFormState | null> {
  const hasPermission = await checkUserPermission('employees', 'edit');
  if (!hasPermission) {
    return {
      type: 'error',
      message: 'Insufficient permissions to add emergency contacts.',
    };
  }

  const cleanedData = cleanFormDataForEmployee(formData);
  const validatedFields = EmergencyContactSchema.safeParse(cleanedData);

  if (!validatedFields.success) {
    return {
      type: 'error',
      message: 'Validation failed.',
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  try {
    await EmployeeService.addEmergencyContact(validatedFields.data);

    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'update',
      resource_type: 'employee',
      resource_id: validatedFields.data.employee_id,
      operation_status: 'success',
      additional_info: {
        action: 'add_emergency_contact',
        contact_name: validatedFields.data.name,
        relationship: validatedFields.data.relationship,
        priority: validatedFields.data.priority
      }
    });

    revalidatePath(`/employees/${validatedFields.data.employee_id}`);
    return {
      type: 'success',
      message: 'Emergency contact added successfully.',
    };
  } catch (error: unknown) {
    console.error('Error adding emergency contact:', error);
    const message = employeeActionErrorMessage(error, 'The emergency contact could not be added. Please try again.');
    return {
      type: 'error',
      message,
    };
  }
}

export async function updateEmergencyContact(
  prevState: ActionFormState | null,
  formData: FormData
): Promise<ActionFormState | null> {
  const hasPermission = await checkUserPermission('employees', 'edit');
  if (!hasPermission) {
    return { type: 'error', message: 'Insufficient permissions to update emergency contacts.' };
  }

  const contactId = formData.get('contact_id') as string;
  if (!contactId) {
    return { type: 'error', message: 'Contact ID is required.' };
  }

  const cleanedData = cleanFormDataForEmployee(formData);
  const validatedFields = EmergencyContactSchema.safeParse(cleanedData);
  if (!validatedFields.success) {
    return { type: 'error', message: 'Validation failed.', errors: validatedFields.error.flatten().fieldErrors };
  }

  try {
    await EmployeeService.updateEmergencyContact(contactId, validatedFields.data);

    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'update',
      resource_type: 'employee',
      resource_id: validatedFields.data.employee_id,
      operation_status: 'success',
      additional_info: { action: 'update_emergency_contact', contact_id: contactId, contact_name: validatedFields.data.name },
    });

    revalidatePath(`/employees/${validatedFields.data.employee_id}`);
    return { type: 'success', message: 'Emergency contact updated successfully.' };
  } catch (error: unknown) {
    console.error('Error updating emergency contact:', error);
    const message = employeeActionErrorMessage(error, 'The emergency contact could not be updated. Please try again.');
    return { type: 'error', message };
  }
}

export async function deleteEmergencyContact(
  prevState: ActionFormState | null,
  formData: FormData
): Promise<ActionFormState | null> {
  const hasPermission = await checkUserPermission('employees', 'edit');
  if (!hasPermission) {
    return { type: 'error', message: 'Insufficient permissions to delete emergency contacts.' };
  }

  const contactId = formData.get('contact_id') as string;
  const employeeId = formData.get('employee_id') as string;
  if (!contactId || !employeeId) {
    return { type: 'error', message: 'Contact ID and Employee ID are required.' };
  }

  try {
    await EmployeeService.deleteEmergencyContact(contactId, employeeId);

    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'delete',
      resource_type: 'employee',
      resource_id: employeeId,
      operation_status: 'success',
      additional_info: { action: 'delete_emergency_contact', contact_id: contactId },
    });

    revalidatePath(`/employees/${employeeId}`);
    return { type: 'success', message: 'Emergency contact deleted.' };
  } catch (error: unknown) {
    console.error('Error deleting emergency contact:', error);
    const message = employeeActionErrorMessage(error, 'The emergency contact could not be deleted. Please try again.');
    return { type: 'error', message };
  }
}

export async function upsertFinancialDetails(
  prevState: ActionFormState | null,
  formData: FormData
): Promise<ActionFormState | null> {
  const hasPermission = await checkUserPermission('employees', 'edit');
  if (!hasPermission) {
    return {
      type: 'error',
      message: 'Insufficient permissions to update financial details.',
    };
  }

  const cleanedData = cleanFormDataForEmployee(formData);
  const validatedFields = FinancialDetailsSchema.safeParse(cleanedData);

  if (!validatedFields.success) {
    return {
      type: 'error',
      message: 'Validation failed.',
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  try {
    await EmployeeService.upsertFinancialDetails(validatedFields.data);

    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'update',
      resource_type: 'employee',
      resource_id: validatedFields.data.employee_id,
      operation_status: 'success',
      additional_info: {
        action: 'update_financial_details',
        fields_updated: Object.keys(validatedFields.data).filter(k => k !== 'employee_id' && (validatedFields.data as any)[k] !== null)
      }
    });

    revalidatePath(`/employees/${validatedFields.data.employee_id}`);
    return {
      type: 'success',
      message: 'Financial details saved successfully.',
    };
  } catch (error: unknown) {
    console.error('Error upserting financial details:', error);
    const message = employeeActionErrorMessage(error, 'The financial details could not be saved. Please try again.');
    return {
      type: 'error',
      message,
    };
  }
}

export async function upsertHealthRecord(
  prevState: ActionFormState | null,
  formData: FormData
): Promise<ActionFormState | null> {
  const hasPermission = await checkUserPermission('employees', 'edit');
  if (!hasPermission) {
    return {
      type: 'error',
      message: 'Insufficient permissions to update health records.',
    };
  }

  // Only the current form's answers are read and saved. The older answers (GP, conditions,
  // disability and so on) are neither read from the form nor written, so they stay as they were.
  const hasAllergies = formData.get('has_allergies') === 'on';
  const allergies = String(formData.get('allergies') ?? '').trim();
  const workSafetyNotes = String(formData.get('work_safety_notes') ?? '').trim();
  const validatedFields = CurrentHealthRecordSchema.safeParse({
    employee_id: formData.get('employee_id'),
    has_allergies: hasAllergies,
    // Unticking "any allergies" hides the box, so its old text goes with it.
    allergies: hasAllergies && allergies ? allergies : null,
    work_safety_notes: workSafetyNotes || null,
  });

  if (!validatedFields.success) {
    return {
      type: 'error',
      message: 'Validation failed.',
      errors: validatedFields.error.flatten().fieldErrors,
    };
  }

  try {
    await EmployeeService.upsertHealthRecord(validatedFields.data);

    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'update',
      resource_type: 'employee',
      resource_id: validatedFields.data.employee_id,
      operation_status: 'success',
      additional_info: {
        action: 'update_health_records',
        fields_updated: Object.keys(validatedFields.data).filter(k => k !== 'employee_id')
      }
    });

    revalidatePath(`/employees/${validatedFields.data.employee_id}`);
    return {
      type: 'success',
      message: 'Health record saved successfully.',
    };
  } catch (error: unknown) {
    console.error('Error upserting health record:', error);
    const message = employeeActionErrorMessage(error, 'The health record could not be saved. Please try again.');
    return {
      type: 'error',
      message,
    };
  }
}

export async function upsertRightToWork(
  prevState: ActionFormState | null,
  formData: FormData
): Promise<ActionFormState | null> {
  const hasPermission = await checkUserPermission('employees', 'edit');
  if (!hasPermission) {
    return {
      type: 'error',
      message: 'Insufficient permissions to update right to work information.',
	    };
	  }

	  const photoStoragePathValue = formData.get('photo_storage_path')
	  const photoStoragePath =
	    typeof photoStoragePathValue === 'string' && photoStoragePathValue.trim().length > 0 ? photoStoragePathValue.trim() : null

	  const cleanedData = cleanFormDataForEmployee(formData, true); // Include files for this one

	  // Handle file field - if it's an empty file, remove it from data before validation
	  if (cleanedData.document_photo && cleanedData.document_photo instanceof File && cleanedData.document_photo.size === 0) {
    delete cleanedData.document_photo;
  }

  const validatedFields = RightToWorkSchema.safeParse(cleanedData);

  if (!validatedFields.success) {
    return {
      type: 'error',
      message: 'Validation failed.',
      errors: validatedFields.error.flatten().fieldErrors,
	    };
	  }

  // A record with no check method does not count as a recorded check (src/lib/employees/right-to-work.ts),
  // so saving one would leave the person blocked and the manager none the wiser.
  if (!validatedFields.data.check_method) {
    return {
      type: 'error',
      message: 'Validation failed.',
      errors: { check_method: ['Choose how the check was done.'] },
    };
  }

	  try {
	    const userInfo = await getCurrentUser();
	    const currentUserId = userInfo.user_id ?? null;

	    // The browser hands us the path it uploaded to, so it must be this employee's right to
	    // work scan (not another file in their folder), and only someone allowed to upload
	    // documents may attach one.
	    if (photoStoragePath && !isRightToWorkStoragePath(validatedFields.data.employee_id, photoStoragePath)) {
	      return {
	        type: 'error',
	        message: 'Invalid upload path.',
	      };
	    }

	    if (photoStoragePath || validatedFields.data.document_photo) {
	      const canUpload = await checkUserPermission('employees', 'upload_documents');
	      if (!canUpload) {
	        return {
	          type: 'error',
	          message: 'You do not have permission to upload employee documents, so nothing was saved.',
	        };
	      }
	    }

	    await EmployeeService.upsertRightToWork(
	      validatedFields.data.employee_id,
	      validatedFields.data,
	      currentUserId,
	      photoStoragePath
	    );

	    await logAuditEvent({
	      ...(userInfo.user_id && { user_id: userInfo.user_id }),
	      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'update',
      resource_type: 'employee',
      resource_id: validatedFields.data.employee_id,
      operation_status: 'success',
	      additional_info: {
	        action: 'update_right_to_work',
	        document_type: validatedFields.data.document_type,
	        verification_date: validatedFields.data.verification_date,
	        photo_uploaded: Boolean(validatedFields.data.document_photo || photoStoragePath),
	      }
	    });

    revalidatePath(`/employees/${validatedFields.data.employee_id}`);
    return {
      type: 'success',
      message: 'Right to work information saved successfully.',
    };
  } catch (error: unknown) {
    console.error('Error upserting right to work:', error);
    // The fallback used to be the error's own text, which for a direct upload carried storage's.
    return {
      type: 'error',
      message: employeeActionErrorMessage(error, 'The right to work details could not be saved. Please try again.'),
    };
  }
}

/**
 * Mints a short-lived link to the employee's right to work scan. Called when someone clicks View
 * or Download, not when the page loads, and every call is audited: the scan is an identity
 * document, so each look at it is recorded.
 */
export async function getRightToWorkPhotoUrl(
  employeeId: string,
  options: { download?: boolean } = {}
): Promise<{ url: string | null; error: string | null }> {
  const hasPermission = await checkUserPermission('employees', 'view_documents');
  if (!hasPermission) {
    return { url: null, error: 'Insufficient permissions to view employee documents.' };
  }

  try {
    // Look up the employee's right-to-work record to get the verified photo path
    const supabase = createAdminClient();
    const { data: rtw, error: fetchError } = await supabase
      .from('employee_right_to_work')
      .select('photo_storage_path')
      .eq('employee_id', employeeId)
      .single();

    if (fetchError || !rtw?.photo_storage_path) {
      return { url: null, error: 'Right to work photo not found.' };
    }

    const url = await EmployeeService.getRightToWorkPhotoUrl(
      rtw.photo_storage_path,
      options.download ? rightToWorkDownloadName(rtw.photo_storage_path) : undefined
    );

    if (url) {
      const userInfo = await getCurrentUser();
      await logAuditEvent({
        ...(userInfo.user_id && { user_id: userInfo.user_id }),
        ...(userInfo.user_email && { user_email: userInfo.user_email }),
        operation_type: options.download ? 'download' : 'view',
        resource_type: 'employee_attachment',
        resource_id: employeeId,
        operation_status: 'success',
        additional_info: {
          attachment_type: 'right_to_work_photo',
          storage_path: rtw.photo_storage_path,
        },
      });
    }

    return { url, error: url ? null : documentLinkFailedMessage(options.download) };
  } catch (error: unknown) {
    // Storage's own text (for example "Object not found") goes to the log, not the toast.
    console.error('Error creating signed URL for right to work photo:', error);
    return { url: null, error: documentLinkFailedMessage(options.download) };
  }
}

export async function deleteRightToWorkPhoto(employeeId: string): Promise<{ error?: string; success?: boolean }> {
  const hasPermission = await checkUserPermission('employees', 'delete_documents');
  if (!hasPermission) {
    return { error: 'Insufficient permissions to delete employee documents.' };
  }

  try {
    const { photoPath } = await EmployeeService.deleteRightToWorkPhoto(employeeId);

    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'delete',
      resource_type: 'employee_attachment',
      resource_id: employeeId,
      operation_status: 'success',
      additional_info: {
        attachment_type: 'right_to_work_photo',
        file_path: photoPath,
      }
    });

    revalidatePath(`/employees/${employeeId}`);
    return { success: true };
  } catch (error: unknown) {
    console.error('Error deleting right to work photo:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function updateOnboardingChecklist(
  employeeId: string,
  field: string,
  checked: boolean
): Promise<{ error?: string; success?: boolean }> {
  const hasPermission = await checkUserPermission('employees', 'edit');
  if (!hasPermission) {
    return { error: 'Insufficient permissions to update onboarding checklist.' };
  }

  try {
    await EmployeeService.updateOnboardingChecklist(employeeId, field, checked);

    const userInfo = await getCurrentUser();
    await logAuditEvent({
      ...(userInfo.user_id && { user_id: userInfo.user_id }),
      ...(userInfo.user_email && { user_email: userInfo.user_email }),
      operation_type: 'update',
      resource_type: 'employee',
      resource_id: employeeId,
      operation_status: 'success',
      additional_info: {
        action: 'update_onboarding_checklist',
        field: field,
        checked: checked,
      }
    });

    revalidatePath(`/employees/${employeeId}`);
    return { success: true };
  } catch (error: unknown) {
    console.error('Error updating onboarding checklist:', errorFields(error));
    // A service refusal (the signed agreement) is shown as written; database text never is.
    return {
      error: isPostgrestError(error) && error.code === '23503'
        ? 'This employee no longer exists, so the checklist was not updated. Refresh the page.'
        : employeeActionErrorMessage(error, 'The checklist could not be updated. Please try again.'),
    };
  }
}

export async function getOnboardingProgress(
  employeeId: string
): Promise<{ data: { completed: number; total: number; percentage: number; items: Array<{ field: OnboardingChecklistField; label: string; completed: boolean; date: string | null }>; data: Record<string, any> | null } | null; error?: string }> {
  const hasPermission = await checkUserPermission('employees', 'view');
  if (!hasPermission) {
    return { data: null, error: 'Insufficient permissions to view onboarding progress.' };
  }

  try {
    const result = await EmployeeService.getOnboardingProgress(employeeId);
    return { data: result };
  } catch (error: unknown) {
    console.error('Error fetching onboarding progress:', error);
    return { data: null, error: getErrorMessage(error) };
  }
}

export type CreateEmployeeWithSetupResult =
  | { type: 'success'; employeeId: string; followUpErrors: string[] }
  | { type: 'error'; message: string; errors?: Record<string, string[] | undefined> | null };

/** A placeholder id, so the contact and right to work schemas can check a section before the employee exists. */
const PENDING_EMPLOYEE_ID = '00000000-0000-0000-0000-000000000000';

function firstFieldError(errors: Record<string, string[] | undefined> | undefined): string | undefined {
  return errors ? Object.values(errors).flat().find((message): message is string => Boolean(message)) : undefined;
}

/**
 * The New Employee page's save: creates the employee, then adds their emergency contacts, right to
 * work check and office checklist ticks, one after another on the server, with one permission check
 * and one revalidate. Each step writes the same audit row as its own action does. The sections are
 * checked before the employee is created, so a bad value never leaves a half-made record; a step
 * that fails after that (a server fault) is returned in followUpErrors and the employee is kept.
 * A right to work scan is uploaded by the browser afterwards (it needs the employee's id).
 */
export async function createEmployeeWithSetup(
  employeeForm: FormData,
  setup: NewEmployeeSetupInput
): Promise<CreateEmployeeWithSetupResult> {
  const needsEdit = setup.contacts.length > 0 || setup.rightToWork !== null || setup.checklist.length > 0;
  const [canCreate, canEdit] = await Promise.all([
    checkUserPermission('employees', 'create'),
    needsEdit ? checkUserPermission('employees', 'edit') : Promise.resolve(true),
  ]);
  if (!canCreate) {
    return { type: 'error', message: 'Insufficient permissions to create employees.' };
  }
  if (!canEdit) {
    return {
      type: 'error',
      message: 'You can create employees but not add their contacts, right to work or checklist. Clear those sections, or ask a manager. Nothing has been saved.',
    };
  }

  // Every section checked first: nothing is created if any of them would be refused.
  const contacts: Array<z.infer<typeof EmergencyContactSchema>> = [];
  for (const contact of setup.contacts) {
    const parsed = EmergencyContactSchema.safeParse({ ...contact, employee_id: PENDING_EMPLOYEE_ID });
    if (!parsed.success) {
      const errors = parsed.error.flatten().fieldErrors;
      return {
        type: 'error',
        message: `${contact.priority} emergency contact: ${firstFieldError(errors) ?? 'please check it'}. Nothing has been saved.`,
        errors,
      };
    }
    contacts.push(parsed.data);
  }
  let rightToWork: z.infer<typeof RightToWorkSchema> | null = null;
  if (setup.rightToWork) {
    const parsed = RightToWorkSchema.safeParse({ ...setup.rightToWork, employee_id: PENDING_EMPLOYEE_ID });
    if (!parsed.success) {
      const errors = parsed.error.flatten().fieldErrors;
      return {
        type: 'error',
        message: `Right to work: ${firstFieldError(errors) ?? 'please check it'}. Nothing has been saved.`,
        errors,
      };
    }
    rightToWork = parsed.data;
  }
  // The agreement tick is the signing feature's alone; anything else not on the checklist is dropped.
  const checklist: OnboardingChecklistField[] = setup.checklist.filter((field) => {
    const name: string = field;
    return (ONBOARDING_CHECKLIST_FIELDS as readonly string[]).includes(name) && name !== 'employee_agreement_accepted';
  });

  const created = await createEmployeeFromForm(employeeForm);
  if (!created || created.type !== 'success' || !created.employeeId) {
    const fieldError = firstFieldError(created?.errors ?? undefined);
    const message = created?.message ?? 'The employee could not be added. Please try again.';
    return { type: 'error', message: fieldError ? `${message} ${fieldError}` : message, errors: created?.errors ?? null };
  }

  const employeeId = created.employeeId;
  const followUpErrors: string[] = created.followUpError ? [created.followUpError] : [];
  const userInfo = await getCurrentUser();
  const auditUser = {
    ...(userInfo.user_id && { user_id: userInfo.user_id }),
    ...(userInfo.user_email && { user_email: userInfo.user_email }),
  };

  for (const contact of contacts) {
    try {
      await EmployeeService.addEmergencyContact({ ...contact, employee_id: employeeId });
      await logAuditEvent({
        ...auditUser,
        operation_type: 'update',
        resource_type: 'employee',
        resource_id: employeeId,
        operation_status: 'success',
        additional_info: {
          action: 'add_emergency_contact',
          contact_name: contact.name,
          relationship: contact.relationship,
          priority: contact.priority,
        },
      });
    } catch (error: unknown) {
      console.error('Error adding emergency contact during setup:', errorFields(error));
      followUpErrors.push(
        `${contact.priority} emergency contact: ${employeeActionErrorMessage(error, 'it could not be saved')}`
      );
    }
  }

  if (rightToWork) {
    try {
      await EmployeeService.upsertRightToWork(employeeId, { ...rightToWork, employee_id: employeeId }, userInfo.user_id ?? null, null);
      await logAuditEvent({
        ...auditUser,
        operation_type: 'update',
        resource_type: 'employee',
        resource_id: employeeId,
        operation_status: 'success',
        additional_info: {
          action: 'update_right_to_work',
          document_type: rightToWork.document_type,
          verification_date: rightToWork.verification_date,
          photo_uploaded: false,
        },
      });
    } catch (error: unknown) {
      console.error('Error saving right to work during setup:', errorFields(error));
      followUpErrors.push(`Right to work check: ${employeeActionErrorMessage(error, 'it could not be saved')}`);
    }
  }

  for (const field of checklist) {
    try {
      await EmployeeService.updateOnboardingChecklist(employeeId, field, true);
      await logAuditEvent({
        ...auditUser,
        operation_type: 'update',
        resource_type: 'employee',
        resource_id: employeeId,
        operation_status: 'success',
        additional_info: { action: 'update_onboarding_checklist', field, checked: true },
      });
    } catch (error: unknown) {
      console.error('Error ticking onboarding checklist during setup:', errorFields(error));
      followUpErrors.push(
        `Checklist "${ONBOARDING_FIELD_CONFIG[field].label}": ${employeeActionErrorMessage(error, 'it could not be ticked')}`
      );
    }
  }

  revalidatePath('/employees');
  revalidatePath(`/employees/${employeeId}`);
  return { type: 'success', employeeId, followUpErrors };
}
