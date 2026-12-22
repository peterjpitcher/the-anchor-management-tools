import { getTodayIsoDate } from '@/lib/dateUtils'
import { hasLeft } from '@/lib/employees/current-staff'
import { effectiveWaiverStatus, type WaiverRuleInput } from '@/lib/private-bookings/waiver-status'
import { createAdminClient } from '@/lib/supabase/admin'
import { isStaffRecordedAcceptance } from './contract-acceptance'
import type { SigningDocumentRow } from './types'

/**
 * Is the record a document belongs to still one that needs signing?
 *
 * A request for signature outlives the moment it was sent, and the record it belongs to moves
 * on: the booking is cancelled, staff mark the quote accepted by phone, the worker leaves, the
 * waiver is signed on paper and uploaded. None of those actions knows about signing, and there
 * are too many of them (and more will be added) to teach each one. So the check lives here, in
 * one place, and is made at the moments that matter: before a reminder goes out, when the
 * signer opens the link, and before a signature is recorded. A closed record means the request
 * is withdrawn, with the reason, instead of chasing someone to sign a contract for an event
 * that is not happening.
 *
 * Returns the reason as a short sentence for the record, or null while the request stands.
 */
export async function findSubjectClosure(
  document: Pick<SigningDocumentRow, 'kind' | 'subject_type' | 'subject_id' | 'context'>
): Promise<string | null> {
  const admin = createAdminClient()

  const bookingClosure = async (bookingId: string, forWaiver: boolean, forContract = false): Promise<string | null> => {
    const { data, error } = await admin
      .from('private_bookings')
      .select('status, waiver_status, outside_food, contract_acceptance_method, items:private_booking_items(item_type, package:catering_packages(requires_waiver))')
      .eq('id', bookingId)
      .maybeSingle()
    if (error) throw new Error(`Could not read the booking: ${error.message}`)
    if (!data) return 'The booking no longer exists'
    if (data.status === 'cancelled') return 'The booking was cancelled'
    // Staff recorded a paper signature or a written confirmation, so there is nothing left to
    // sign. Paying the deposit also accepts the contract, but does not close the request: a
    // customer who has paid may still sign.
    if (forContract && isStaffRecordedAcceptance(data.contract_acceptance_method)) {
      return 'The contract was accepted another way'
    }
    if (forWaiver && data.waiver_status === 'signed') return 'The waiver was recorded as signed by staff'
    // Staff unticked "Outside food" after the agreement went out: there is nothing left to sign.
    if (forWaiver && effectiveWaiverStatus(data as WaiverRuleInput) === 'not_required') return 'The booking no longer has outside food'
    return null
  }

  /**
   * A deduction agreement stands while its deduction is still open. A cancelled booking does not
   * close it: a deduction can follow a cancelled event (SOP section 25).
   */
  const deductionClosure = async (bookingId: string, deductionId: unknown): Promise<string | null> => {
    const { data: booking, error: bookingError } = await admin
      .from('private_bookings')
      .select('id')
      .eq('id', bookingId)
      .maybeSingle()
    if (bookingError) throw new Error(`Could not read the booking: ${bookingError.message}`)
    if (!booking) return 'The booking no longer exists'
    // A request with no deduction named has nothing left to agree to.
    if (typeof deductionId !== 'string') return 'The deduction no longer exists'
    const { data, error } = await admin
      .from('private_booking_deductions')
      .select('status')
      .eq('id', deductionId)
      .eq('booking_id', bookingId)
      .maybeSingle()
    if (error) throw new Error(`Could not read the deduction: ${error.message}`)
    if (!data) return 'The deduction no longer exists'
    if (data.status === 'rejected') return 'The deduction was rejected'
    if (data.status === 'applied') return 'The deduction has been applied'
    return null
  }

  /**
   * A training document stands while its training item is still waiting for it. A manager who
   * waives or cancels the item, or a person who leaves, closes it: there is nothing to confirm.
   */
  const trainingClosure = async (context: Record<string, unknown>): Promise<string | null> => {
    const training = context.training as { assignment_id?: unknown } | undefined
    const assignmentId = typeof training?.assignment_id === 'string' ? training.assignment_id : null
    if (!assignmentId) return null
    const { data, error } = await admin
      .from('training_assignments')
      .select('status')
      .eq('id', assignmentId)
      .maybeSingle()
    if (error) throw new Error(`Could not read the training record: ${error.message}`)
    if (!data) return 'The training record no longer exists'
    if (data.status === 'cancelled') return 'The training was cancelled'
    if (data.status === 'waived') return 'The training was waived'
    if (data.status === 'completed') return 'The training is already complete'
    return null
  }

  switch (document.subject_type) {
    case 'private_booking':
      if (document.kind === 'deposit_deduction_agreement') {
        return deductionClosure(document.subject_id, document.context.deduction_id)
      }
      return bookingClosure(
        document.subject_id,
        document.kind === 'private_booking_waiver',
        document.kind === 'private_booking_contract'
      )

    case 'vendor': {
      // A supplier confirmation is for one booking, and is moot once that booking is.
      const bookingId = document.context.private_booking_id
      return typeof bookingId === 'string' ? bookingClosure(bookingId, false) : null
    }

    case 'quote': {
      const { data, error } = await admin
        .from('quotes')
        // The live quotes table has no deleted_at column (checked 13 October 2026); a deleted
        // quote is simply gone.
        .select('status, valid_until')
        .eq('id', document.subject_id)
        .maybeSingle()
      if (error) throw new Error(`Could not read the quote: ${error.message}`)
      if (!data) return 'The quote no longer exists'
      if (data.status === 'accepted') return 'Staff marked the quote as accepted'
      if (data.status === 'rejected') return 'The quote was marked as rejected'
      if (data.status === 'expired') return 'The quote has expired'
      if (typeof data.valid_until === 'string' && data.valid_until.slice(0, 10) < getTodayIsoDate()) {
        return 'The quote has passed its valid-until date'
      }
      return null
    }

    case 'employee': {
      const { data, error } = await admin
        .from('employees')
        .select('status, employment_end_date')
        .eq('employee_id', document.subject_id)
        .maybeSingle()
      if (error) throw new Error(`Could not read the employee: ${error.message}`)
      if (!data) return 'The employee record no longer exists'
      // Former, or on notice and past their last working day.
      if (hasLeft(data)) return 'They no longer work here'
      if (document.kind === 'training_completion' || document.kind === 'training_signoff') {
        return trainingClosure(document.context)
      }
      return null
    }

    case 'recruitment_application': {
      const { data, error } = await admin
        .from('recruitment_applications')
        .select('status')
        .eq('id', document.subject_id)
        .maybeSingle()
      if (error) throw new Error(`Could not read the application: ${error.message}`)
      if (!data) return 'The application no longer exists'
      if (data.status === 'hired') return 'The candidate has been hired'
      if (data.status !== 'offered') return 'The application is no longer at the offer stage'
      return null
    }

    case 'invoice_vendor':
      return null

    // The subject is the series of drafts. Nothing about it can close a request that was sent.
    case 'signing_upload':
      return null
  }
}

/**
 * Is a request that is still open worth chasing?
 *
 * Softer than findSubjectClosure, and used only before a reminder goes out. A closure withdraws
 * the request, so the signer can no longer sign; this only stops the chasing and leaves the link
 * working. The two differ for a booking contract the customer accepted by paying the deposit:
 * the request stands (a customer who has paid may still sign) but nobody should be chased to sign
 * something that already binds them. The same goes for a booking that has finished.
 *
 * - Contract: no reminder once it is accepted by any method (signature, deposit payment, paper,
 *   written confirmation), or the booking is cancelled or completed. A contract the deposit did
 *   not accept (the deposit was taken before the contract went out) is still chased.
 * - Food agreement (waiver): chased until it is signed or the booking is cancelled or completed.
 *   Signed and "no longer needed" are already handled by findSubjectClosure.
 * - Every other kind: always worth chasing while the request is open. A deduction agreement
 *   follows a finished event by design, so a completed booking does not stop it.
 *
 * Returns the reason, or null while the reminders should carry on. Throws when the booking
 * cannot be read: the caller skips the reminder for today and reports it.
 */
export async function findReasonToStopReminders(
  document: Pick<SigningDocumentRow, 'kind' | 'subject_type' | 'subject_id'>
): Promise<string | null> {
  if (document.subject_type !== 'private_booking') return null
  if (document.kind !== 'private_booking_contract' && document.kind !== 'private_booking_waiver') return null

  const { data, error } = await createAdminClient()
    .from('private_bookings')
    .select('status, contract_accepted_at')
    .eq('id', document.subject_id)
    .maybeSingle()
  if (error) throw new Error(`Could not read the booking: ${error.message}`)
  if (!data) return 'The booking no longer exists'
  if (data.status === 'cancelled') return 'The booking was cancelled'
  if (data.status === 'completed') return 'The booking is complete'
  if (document.kind === 'private_booking_contract' && data.contract_accepted_at) {
    return 'The contract has already been accepted'
  }
  return null
}
