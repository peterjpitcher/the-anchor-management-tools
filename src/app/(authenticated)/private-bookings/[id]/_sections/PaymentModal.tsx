"use client";

import { useState, useEffect } from "react";
import { recordDepositPayment, recordFinalPayment } from '@/app/actions/privateBookingActions';
import { Button, Fieldset, Input, Modal, Radio, toast } from '@/ds';
import { PAYMENT_METHODS, withSubmitErrorToast } from './shared';

// Payment Modal Component
export interface PaymentModalProps {
  open: boolean;
  onClose: () => void;
  bookingId: string;
  type: "deposit" | "final";
  amount: number;
  maxAmount?: number;
  onSuccess: () => void;
}

export function PaymentModal({
  open: isOpen,
  onClose,
  bookingId,
  type,
  amount,
  maxAmount,
  onSuccess,
}: PaymentModalProps) {
  const [paymentMethod, setPaymentMethod] = useState<
    "cash" | "card" | "invoice"
  >("card");
  const [customAmount, setCustomAmount] = useState(amount.toFixed(2));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [amountError, setAmountError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setCustomAmount(Number.isFinite(amount) ? amount.toFixed(2) : "0.00");
    setAmountError(null);
  }, [amount, isOpen]);

  const handleAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setCustomAmount(e.target.value);
    setAmountError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (type === "final") {
      const parsed = parseFloat(customAmount);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setAmountError("Please enter a valid amount greater than £0.");
        return;
      }
      if (maxAmount !== undefined && parsed > maxAmount + 0.005) {
        setAmountError(`Amount cannot exceed the remaining balance of £${maxAmount.toFixed(2)}.`);
        return;
      }
    }

    setIsSubmitting(true);

    const formData = new FormData();
    formData.set("payment_method", paymentMethod);
    formData.set("amount", customAmount);

    const result =
      type === "deposit"
        ? await recordDepositPayment(bookingId, formData)
        : await recordFinalPayment(bookingId, formData);

    if (result.success) {
      // The deposit is in but the booking did not confirm: say why, and keep it on screen long
      // enough to read (review BK-005).
      const warning = "warning" in result && typeof result.warning === "string" ? result.warning : null;
      if (warning) toast.warning(warning, { duration: 15000 });
      onSuccess();
      onClose();
    } else {
      toast.error(result.error ?? "Failed to record the payment.");
    }
    setIsSubmitting(false);
  };

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Record Payment"
      description={type === "deposit" ? "The booking's deposit" : "Towards the remaining balance"}
      footer={
        <>
          <Button type="button" onClick={onClose} variant="secondary">
            Cancel
          </Button>
          <Button type="submit" form={`record-payment-${type}`} variant="primary" loading={isSubmitting}>
            Record Payment
          </Button>
        </>
      }
    >
      <form id={`record-payment-${type}`} onSubmit={withSubmitErrorToast(handleSubmit)} className="space-y-4">
        {type === "deposit" ? (
          // The deposit is fixed, so the amount is shown in a read-only field rather than typed.
          <Input
            label="Payment Amount (£)"
            value={Number(customAmount).toFixed(2)}
            readOnly
            hint="Deposit amount is fixed and cannot be changed."
          />
        ) : (
          <Input
            label="Payment Amount (£)"
            type="number"
            value={customAmount}
            onChange={handleAmountChange}
            step="0.01"
            min="0.01"
            max={maxAmount !== undefined ? maxAmount.toFixed(2) : undefined}
            required
            error={amountError ?? undefined}
            hint={
              maxAmount !== undefined
                ? `Remaining balance: £${maxAmount.toFixed(2)}. You may record a partial payment.`
                : undefined
            }
          />
        )}

        <Fieldset legend="Payment Method">
          {PAYMENT_METHODS.map((method) => (
            <Radio
              key={method.value}
              name={`payment-method-${type}`}
              value={method.value}
              label={method.label}
              checked={paymentMethod === method.value}
              onChange={(value) =>
                setPaymentMethod(value as "cash" | "card" | "invoice")
              }
            />
          ))}
        </Fieldset>
      </form>
    </Modal>
  );
}
