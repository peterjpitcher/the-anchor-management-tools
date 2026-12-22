"use client";

import { useState, useEffect } from "react";
import { toLondonDateTimeLocalValue, parseLondonDateTimeLocalToIso } from "@/lib/dateUtils";
import { updateBookingStatus, cancelPrivateBooking, getCancellationPreview, getCompletionPreview } from '@/app/actions/privateBookingActions';
import type { BookingStatus } from "@/types/private-bookings";
import { Alert, Badge, Button, Empty, Field, Fieldset, Input, Modal, Radio, Select, Spinner, Textarea, toast } from '@/ds';
import { formatCurrency } from '@/lib/format';
import { CancellationReasonFields } from '@/components/private-bookings/CancellationReasonFields';
import { resolvePrivateBookingCancellationReason, type PrivateBookingCancellationReasonCode } from '@/lib/private-bookings/cancellation-reasons';
import { CANCELLATION_OUTCOME_TONE, privateBookingStatusTone, type CancellationOutcome } from '../../_shared/status-ui';
import { statusConfig } from './shared';

// Status Change Modal Component
export interface StatusModalProps {
  open: boolean;
  onClose: () => void;
  bookingId: string;
  currentStatus: BookingStatus;
  onSuccess: () => void;
}

type CancellationPreview = {
  // The outcomes, and their badge colours, are named in the shared status-ui file.
  outcome: CancellationOutcome | null;
  refund_amount: number;
  retained_amount: number;
  deposit_deduction: number;
  max_retainable: number;
  /** The refund before any costs are kept: the most that may be kept for costs (D26). */
  refund_before_costs?: number;
  preview_body: string | null;
  /** True for staff without view_pricing: the amounts are 0 and must not be shown. */
  pricing_hidden?: boolean;
  error?: string;
};

const CANCELLATION_OUTCOME_LABEL: Record<
  NonNullable<CancellationPreview['outcome']>,
  string
> = {
  no_money: 'No money changed hands',
  refundable: 'Balance refundable (deposit retained)',
  deposit_partial_refund: 'Deposit refundable less 5% admin deduction',
  gm_review_required: "Less than 30 days' notice: manager decides deposit retention",
  manual_review: 'Manual review',
};

const getCancellationOutcomeLabel = (preview: CancellationPreview): string => {
  if (!preview.outcome) return '';
  if (preview.outcome === 'gm_review_required' && preview.pricing_hidden !== true) {
    return `Less than 30 days' notice: manager decides deposit retention (up to ${formatCurrency(preview.max_retainable)})`;
  }
  return CANCELLATION_OUTCOME_LABEL[preview.outcome];
};

export function StatusModal({
  open: isOpen,
  onClose,
  bookingId,
  currentStatus,
  onSuccess,
}: StatusModalProps) {
  const [newStatus, setNewStatus] = useState<BookingStatus>(currentStatus);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [cancelPreview, setCancelPreview] =
    useState<CancellationPreview | null>(null);
  const [completePreview, setCompletePreview] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // SOP §14: <30 days with a paid deposit, the manager decides how much of
  // the deposit (0..max_retainable) to retain, with a recorded reason.
  const [retainedAmountStr, setRetainedAmountStr] = useState('');
  const [retentionReason, setRetentionReason] = useState('');
  const [retentionSeeded, setRetentionSeeded] = useState(false);
  // Owner decision D26: direct costs already committed may be kept back from the refund, with a
  // reason. Blank means none.
  const [costsStr, setCostsStr] = useState('');
  const [costsReason, setCostsReason] = useState('');
  // SOP §14: capture how the cancellation reached us. A phone call alone is
  // not written cancellation, so record the channel and when it was received.
  const [cancelChannel, setCancelChannel] = useState<
    'email' | 'whatsapp' | 'text' | 'phone' | 'in_person' | 'other'
  >('email');
  const [cancelReceivedAt, setCancelReceivedAt] = useState('');
  // Why it is being cancelled: required, from the fixed list (growth review, 13 November 2026).
  const [cancelReasonCode, setCancelReasonCode] = useState<PrivateBookingCancellationReasonCode | ''>('');
  const [cancelReasonNote, setCancelReasonNote] = useState('');

  // Reset state when modal opens / changes booking.
  useEffect(() => {
    if (isOpen) {
      setNewStatus(currentStatus);
      setCancelPreview(null);
      setCompletePreview(null);
      setPreviewLoading(false);
      setIsSubmitting(false);
      setRetainedAmountStr('');
      setRetentionReason('');
      setRetentionSeeded(false);
      setCostsStr('');
      setCostsReason('');
      setCancelChannel('email');
      setCancelReceivedAt(toLondonDateTimeLocalValue(new Date()));
      setCancelReasonCode('');
      setCancelReasonNote('');
    }
  }, [isOpen, currentStatus]);

  // Fetch preview body whenever the admin selects cancel / complete.
  useEffect(() => {
    let active = true;

    async function loadPreview() {
      if (!isOpen) return;

      try {
        if (newStatus === 'cancelled' && currentStatus !== 'cancelled') {
          setPreviewLoading(true);
          const preview = await getCancellationPreview(bookingId);
          if (!active) return;
          setCancelPreview(preview);
          // Without pricing access the retention is not decided here (a manager cancels instead).
          if (preview.outcome === 'gm_review_required' && preview.pricing_hidden !== true) {
            // Default the retention to the maximum; the manager can reduce it.
            setRetainedAmountStr((prev) =>
              prev === '' ? preview.max_retainable.toFixed(2) : prev,
            );
            setRetentionSeeded(true);
          }
          setPreviewLoading(false);
        } else if (newStatus === 'completed' && currentStatus !== 'completed') {
          setPreviewLoading(true);
          const preview = await getCompletionPreview(bookingId);
          if (!active) return;
          setCompletePreview(preview.preview_body);
          setPreviewLoading(false);
        } else {
          setCancelPreview(null);
          setCompletePreview(null);
        }
      } catch {
        // A failed preview must not become an unhandled rejection; stop the spinner and leave
        // the preview empty (a toast would fire after the admin has left the page).
        if (active) setPreviewLoading(false);
      }
    }

    void loadPreview();
    return () => {
      active = false;
    };
  }, [newStatus, isOpen, bookingId, currentStatus]);

  // Live-update the message preview as the manager adjusts the retained amount or the costs kept.
  useEffect(() => {
    if (!isOpen || newStatus !== 'cancelled') return;
    if (!retentionSeeded && costsStr.trim() === '') return;
    const parsed = Number(retainedAmountStr);
    const retention = retentionSeeded && Number.isFinite(parsed) && parsed >= 0 ? { retainedAmount: parsed } : null;
    if (retentionSeeded && !retention) return;
    const costs = Number(costsStr);
    const costsKept = costsStr.trim() !== '' && Number.isFinite(costs) && costs > 0 ? { amount: costs } : null;

    const handle = setTimeout(async () => {
      const preview = await getCancellationPreview(bookingId, retention, costsKept);
      setCancelPreview(preview);
    }, 400);
    return () => clearTimeout(handle);
  }, [retainedAmountStr, retentionSeeded, costsStr, isOpen, newStatus, bookingId]);

  const handleSubmit = async () => {
    let retention: { retainedAmount: number; reason: string } | null = null;
    if (
      newStatus === 'cancelled' &&
      cancelPreview?.outcome === 'gm_review_required'
    ) {
      const parsed = Number(retainedAmountStr);
      const max = cancelPreview.max_retainable;
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) {
        toast.error(
          `Retained amount must be between £0 and £${max.toFixed(2)}`,
        );
        return;
      }
      if (parsed > 0 && !retentionReason.trim()) {
        toast.error(
          'Please record the reason for retaining part or all of the deposit',
        );
        return;
      }
      retention = { retainedAmount: parsed, reason: retentionReason.trim() };
    }

    let costsKept: { amount: number; reason: string } | null = null;
    if (newStatus === 'cancelled' && costsStr.trim() !== '') {
      const parsedCosts = Number(costsStr);
      const most = cancelPreview?.refund_before_costs ?? 0;
      if (!Number.isFinite(parsedCosts) || parsedCosts <= 0 || parsedCosts > most + 0.005) {
        toast.error(`Costs kept must be between £0.01 and £${most.toFixed(2)}`);
        return;
      }
      if (!costsReason.trim()) {
        toast.error('Please record what the costs kept were for');
        return;
      }
      costsKept = { amount: parsedCosts, reason: costsReason.trim() };
    }

    // The reason is required; the server action checks it again.
    const cancelReason = resolvePrivateBookingCancellationReason({ code: cancelReasonCode, note: cancelReasonNote });
    if (newStatus === 'cancelled' && !cancelReason.ok) {
      toast.error(cancelReason.error);
      return;
    }

    // SOP §14: record how and when the cancellation reached us.
    const capture =
      newStatus === 'cancelled'
        ? {
            channel: cancelChannel,
            receivedAt: parseLondonDateTimeLocalToIso(cancelReceivedAt) ?? undefined,
          }
        : null;

    setIsSubmitting(true);
    // Cancellations go through the dedicated cancel action so the manager's
    // retention decision (SOP §14) reaches the service layer.
    const result =
      newStatus === 'cancelled'
        ? await cancelPrivateBooking(
            bookingId,
            { code: cancelReasonCode as PrivateBookingCancellationReasonCode, note: cancelReasonNote },
            retention,
            capture,
            costsKept,
          )
        : await updateBookingStatus(bookingId, newStatus);
    if ('success' in result && result.success) {
      // BK-065: an invoice with money on it stays open for a credit note; say so.
      const openInvoices = ('invoices' in result && Array.isArray(result.invoices) ? result.invoices : [])
        .filter((invoice: { result: string }) => invoice.result !== 'voided');
      if (openInvoices.length > 0) {
        toast.error(
          `Booking cancelled, but ${openInvoices.map((invoice: { invoiceNumber: string | null }) => invoice.invoiceNumber ?? 'an invoice').join(', ')} could not be cancelled. Issue a credit note for anything paid on it.`,
        );
      }
      // Diners, event seats or events already in the rooms that night (D24: warned, not refused).
      if ('warning' in result && result.warning) toast.warning(result.warning, { duration: 12000 });
      onSuccess();
      onClose();
    } else if ('error' in result && result.error) {
      toast.error(result.error);
    }
    setIsSubmitting(false);
  };

  const statusFlow: Record<BookingStatus, BookingStatus[]> = {
    draft: ["confirmed", "cancelled"],
    confirmed: ["completed", "cancelled"],
    completed: [],
    cancelled: ["draft"],
  };

  const availableStatuses = statusFlow[currentStatus] || [];

  const showCancelPreview =
    newStatus === 'cancelled' && currentStatus !== 'cancelled';
  const showCompletePreview =
    newStatus === 'completed' && currentStatus !== 'completed';
  const isDestructive = newStatus === 'cancelled';
  // A cancellation that needs a deposit retention decision cannot be made without pricing access.
  const cancelNeedsManager =
    showCancelPreview &&
    cancelPreview?.pricing_hidden === true &&
    cancelPreview.outcome === 'gm_review_required';

  // The customer message each choice sends is previewed in the dialog, so the button names only
  // the action. Next to Cancel Booking the dismiss button is Keep Booking, never a second Cancel.
  const confirmLabel = newStatus === 'cancelled'
    ? 'Cancel Booking'
    : newStatus === 'completed'
      ? 'Mark as Complete'
      : 'Change Status';

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Change Status"
      mobileFullscreen
      footer={
        availableStatuses.length > 0 ? (
          <>
            <Button type="button" onClick={onClose} variant="secondary">
              {isDestructive ? 'Keep Booking' : 'Cancel'}
            </Button>
            <Button
              type="button"
              onClick={handleSubmit}
              disabled={newStatus === currentStatus || cancelNeedsManager}
              loading={isSubmitting}
              variant={isDestructive ? 'danger' : 'primary'}
            >
              {confirmLabel}
            </Button>
          </>
        ) : (
          <Button type="button" onClick={onClose} variant="secondary">
            Close
          </Button>
        )
      }
    >
      <div className="space-y-4">
        <div>
          <p className="text-sm text-text-muted">Current status:</p>
          <div className="flex items-center mt-1">
            <Badge tone={privateBookingStatusTone(currentStatus)}>
              {statusConfig[currentStatus].label}
            </Badge>
          </div>
        </div>

        {availableStatuses.length > 0 ? (
          <>
            <Fieldset legend="Change To">
              {availableStatuses.map((status) => (
                <Radio
                  key={status}
                  name="new-booking-status"
                  value={status}
                  label={statusConfig[status].label}
                  description={
                    status === "confirmed"
                      ? "Customer will receive confirmation SMS"
                      : undefined
                  }
                  checked={newStatus === status}
                  onChange={(value) => setNewStatus(value as BookingStatus)}
                  className="rounded-default border border-border p-3"
                />
              ))}
            </Fieldset>

            {showCancelPreview && (
              <>
                {/* The alert only reports the outcome; the questions it raises sit below it, so no
                    form field is inside a live region. */}
                <Alert tone="danger" title="Cancel Booking" role="status">
                  {previewLoading ? (
                    <div className="flex items-center gap-2">
                      <Spinner size="sm" />
                      Computing outcome…
                    </div>
                  ) : cancelPreview?.error ? (
                    <p>{cancelPreview.error}</p>
                  ) : cancelPreview ? (
                    <div className="space-y-3">
                      {cancelPreview.outcome && (
                        <div className="flex items-center gap-2">
                          <Badge
                            tone={
                              CANCELLATION_OUTCOME_TONE[cancelPreview.outcome]
                            }
                          >
                            {getCancellationOutcomeLabel(cancelPreview)}
                          </Badge>
                        </div>
                      )}
                      {cancelPreview.pricing_hidden === true && (
                        <p className="text-sm text-text">
                          {cancelPreview.outcome === 'gm_review_required'
                            ? 'Part of the deposit may be kept on this cancellation. A manager with pricing access decides how much, so ask one to cancel this booking.'
                            : 'Refund amounts, and a guest message that names one, are shown only to staff with pricing access.'}
                        </p>
                      )}
                      {cancelPreview.pricing_hidden !== true && cancelPreview.refund_amount > 0 && (
                        <p className="text-sm text-text">
                          Refund:{' '}
                          <strong>
                            {formatCurrency(cancelPreview.refund_amount)}
                          </strong>{' '}
                          within 10 working days
                        </p>
                      )}
                      {cancelPreview.pricing_hidden !== true && cancelPreview.retained_amount > 0 && (
                        <p className="text-sm text-text">
                          Retained:{' '}
                          <strong>
                            {formatCurrency(cancelPreview.retained_amount)}
                          </strong>
                        </p>
                      )}
                    </div>
                  ) : null}
                </Alert>

                {/* Always shown when cancelling, even if the outcome could not be worked out: the
                    reason is required, so staff must always be able to give it. */}
                <CancellationReasonFields
                  code={cancelReasonCode}
                  note={cancelReasonNote}
                  onCodeChange={setCancelReasonCode}
                  onNoteChange={setCancelReasonNote}
                  disabled={isSubmitting}
                />

                {!previewLoading && cancelPreview && !cancelPreview.error && (
                  <>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <Field
                        label="How was the cancellation received?"
                        hint="A phone call on its own is not a written cancellation: ask the customer to confirm in writing where you can."
                      >
                        <Select
                          value={cancelChannel}
                          onChange={(e) =>
                            setCancelChannel(
                              e.target.value as
                                | 'email'
                                | 'whatsapp'
                                | 'text'
                                | 'phone'
                                | 'in_person'
                                | 'other',
                            )
                          }
                          disabled={isSubmitting}
                          options={[
                            { value: 'email', label: 'Email' },
                            { value: 'whatsapp', label: 'WhatsApp' },
                            { value: 'text', label: 'Text' },
                            { value: 'phone', label: 'Phone' },
                            { value: 'in_person', label: 'In person' },
                            { value: 'other', label: 'Other' },
                          ]}
                        />
                      </Field>
                      <Field label="Received at">
                        <Input
                          type="datetime-local"
                          value={cancelReceivedAt}
                          onChange={(e) => setCancelReceivedAt(e.target.value)}
                          disabled={isSubmitting}
                        />
                      </Field>
                    </div>
                    {cancelPreview.pricing_hidden !== true && cancelPreview.outcome === 'gm_review_required' && (
                      <>
                        <Field
                          label="Deposit to retain (£)"
                          hint={`Manager decision: up to ${formatCurrency(cancelPreview.max_retainable)} of the paid deposit. Retaining anything requires manager permission.`}
                        >
                          <Input
                            type="number"
                            min="0"
                            max={cancelPreview.max_retainable.toFixed(2)}
                            step="0.01"
                            value={retainedAmountStr}
                            onChange={(e) => setRetainedAmountStr(e.target.value)}
                            disabled={isSubmitting}
                          />
                        </Field>
                        {Number(retainedAmountStr) > 0 && (
                          <Field label="Reason for retaining the deposit">
                            <Textarea
                              value={retentionReason}
                              onChange={(e) => setRetentionReason(e.target.value)}
                              rows={2}
                              required
                              disabled={isSubmitting}
                              placeholder="Required when retaining any of the deposit"
                            />
                          </Field>
                        )}
                      </>
                    )}
                    {cancelPreview.pricing_hidden !== true && (cancelPreview.refund_before_costs ?? 0) > 0 && (
                      <>
                        <Field
                          label="Costs already committed to keep (£, optional)"
                          hint={`Direct costs the booking has already run up, kept back from the refund. Up to ${formatCurrency(cancelPreview.refund_before_costs ?? 0)}. Needs manager permission.`}
                        >
                          <Input
                            type="number"
                            min="0"
                            max={(cancelPreview.refund_before_costs ?? 0).toFixed(2)}
                            step="0.01"
                            value={costsStr}
                            onChange={(e) => setCostsStr(e.target.value)}
                            disabled={isSubmitting}
                          />
                        </Field>
                        {Number(costsStr) > 0 && (
                          <Field label="What the costs were for">
                            <Textarea
                              value={costsReason}
                              onChange={(e) => setCostsReason(e.target.value)}
                              rows={2}
                              required
                              disabled={isSubmitting}
                              placeholder="For example, the DJ's deposit we can't get back"
                            />
                          </Field>
                        )}
                      </>
                    )}
                    {cancelPreview.preview_body && (
                      <div>
                        <p className="text-xs font-medium text-text-muted mb-1">
                          Customer will receive:
                        </p>
                        <pre className="whitespace-pre-wrap rounded-sm border border-border bg-surface p-3 text-sm text-text">
                          {cancelPreview.preview_body}
                        </pre>
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {showCompletePreview && (
              <Alert tone="info" title="Mark as Complete" role="status">
                <div className="space-y-3">
                {previewLoading ? (
                  <div className="flex items-center gap-2">
                    <Spinner size="sm" />
                    Loading preview…
                  </div>
                ) : completePreview ? (
                  <div>
                    <p className="text-xs font-medium text-text-muted mb-1">
                      Customer will receive:
                    </p>
                    <pre className="whitespace-pre-wrap rounded-sm border border-border bg-surface p-3 text-sm text-text">
                      {completePreview}
                    </pre>
                  </div>
                ) : null}
                <p className="text-xs text-text-muted">
                  A separate decision email about Google reviews will be sent
                  to the manager the following morning.
                </p>
                </div>
              </Alert>
            )}

          </>
        ) : (
          <Empty
            size="sm"
            title="No status changes available"
            description="A completed booking cannot change status."
          />
        )}
      </div>
    </Modal>
  );
}
