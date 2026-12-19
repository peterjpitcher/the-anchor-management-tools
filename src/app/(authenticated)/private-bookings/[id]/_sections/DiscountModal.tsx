"use client";

import { useState } from "react";
import { applyBookingDiscount } from '@/app/actions/privateBookingActions';
import { Button, Field, Fieldset, Input, Modal, Segmented, Textarea, toast } from '@/ds';
import { DISCOUNT_TYPE_OPTIONS, withSubmitErrorToast, formatMoney } from './shared';

// Discount Modal Component
export interface DiscountModalProps {
  open: boolean;
  onClose: () => void;
  bookingId: string;
  currentTotal: number;
  onSuccess: () => void;
}

export function DiscountModal({
  open: isOpen,
  onClose,
  bookingId,
  currentTotal,
  onSuccess,
}: DiscountModalProps) {
  const [discountType, setDiscountType] = useState<"percent" | "fixed">(
    "percent",
  );
  const [discountAmount, setDiscountAmount] = useState("");
  const [reason, setReason] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);

    const result = await applyBookingDiscount(bookingId, {
      discount_type: discountType,
      discount_amount: parseFloat(discountAmount),
      discount_reason: reason,
    });

    if (result.success) {
      if (result.warning) toast.warning(result.warning, { duration: 12000 });
      onSuccess();
      onClose();
    } else {
      toast.error(result.error ?? "Failed to apply the discount.");
    }
    setIsSubmitting(false);
  };

  const calculateDiscount = () => {
    if (!discountAmount) return 0;
    const amount = parseFloat(discountAmount);
    return discountType === "percent" ? (currentTotal * amount) / 100 : amount;
  };

  const calculateNewTotal = () => {
    return Math.max(0, currentTotal - calculateDiscount());
  };

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Apply Discount"
      mobileFullscreen
      footer={
        <>
          <Button type="button" onClick={onClose} variant="secondary">
            Cancel
          </Button>
          <Button
            type="submit"
            form="pb-discount-form"
            variant="primary"
            disabled={!discountAmount}
            loading={isSubmitting}
          >
            Apply Discount
          </Button>
        </>
      }
    >
      <form id="pb-discount-form" onSubmit={withSubmitErrorToast(handleSubmit)} className="space-y-4">
        <Fieldset legend="Discount Type">
          <Segmented
            aria-label="Discount type"
            options={DISCOUNT_TYPE_OPTIONS}
            value={discountType}
            onChange={(id) => setDiscountType(id as "percent" | "fixed")}
          />
        </Fieldset>

        <Field
          label={discountType === "percent" ? "Percentage (%)" : "Amount (£)"}
        >
          <Input
            type="number"
            value={discountAmount}
            onChange={(e) => setDiscountAmount(e.target.value)}
            step="0.01"
            min="0"
            max={discountType === "percent" ? "100" : undefined}
            required
          />
        </Field>

        <Field label="Reason for Discount" hint="Printed on the customer's contract next to the discount, so write it as you would say it to them.">
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            required
            maxLength={200}
            placeholder="e.g., Early bird discount, loyalty customer, etc."
          />
        </Field>

        {/* Preview */}
        {discountAmount && (
          <div className="bg-surface-2 p-4 rounded-default">
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-text-muted">Current Total:</span>
                <span className="font-medium">{formatMoney(currentTotal)}</span>
              </div>
              <div className="flex justify-between text-danger-fg">
                <span>Discount:</span>
                <span className="font-medium">
                  -{formatMoney(calculateDiscount())}
                </span>
              </div>
              <div className="flex justify-between text-base font-semibold">
                <span>New Total:</span>
                <span>{formatMoney(calculateNewTotal())}</span>
              </div>
            </div>
          </div>
        )}

      </form>
    </Modal>
  );
}
