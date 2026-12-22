"use client";

import { useState, useEffect } from "react";
import { updateBookingItem } from '@/app/actions/privateBookingActions';
import type { PrivateBookingItem } from "@/types/private-bookings";
import { Button, Field, Fieldset, Input, Modal, Select, Textarea, toast } from '@/ds';
import { withSubmitErrorToast, formatMoney } from './shared';

// Edit Item Modal
export interface EditItemModalProps {
  open: boolean;
  onClose: () => void;
  item: PrivateBookingItem;
  onSuccess: () => void;
}

export function EditItemModal({
  open: isOpen,
  onClose,
  item,
  onSuccess,
}: EditItemModalProps) {
  const [description, setDescription] = useState(item.description);
  const [quantity, setQuantity] = useState(item.quantity.toString());
  const [unitPrice, setUnitPrice] = useState(item.unit_price.toString());
  const [discountValue, setDiscountValue] = useState(
    item.discount_value?.toString() || "",
  );
  const [discountType, setDiscountType] = useState<"percent" | "fixed">(
    item.discount_type || "percent",
  );
  const [notes, setNotes] = useState(item.notes || "");
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    // Reset form when item changes
    setDescription(item.description);
    setQuantity(item.quantity.toString());
    setUnitPrice(item.unit_price.toString());
    setDiscountValue(item.discount_value?.toString() || "");
    setDiscountType(item.discount_type || "percent");
    setNotes(item.notes || "");
  }, [item]);

  const calculateLineTotal = () => {
    const qty = Number.parseFloat(quantity) || 0;
    const price = parseFloat(unitPrice) || 0;
    const discount = parseFloat(discountValue) || 0;

    let subtotal = qty * price;

    if (discount > 0) {
      if (discountType === "percent") {
        subtotal = subtotal * (1 - discount / 100);
      } else {
        subtotal = Math.max(0, subtotal - discount);
      }
    }

    return subtotal;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);

    const trimmedDescription = description.trim();
    if (!trimmedDescription) {
      toast.error("Description cannot be empty");
      setIsSubmitting(false);
      return;
    }

    const parsedQuantity = Number.parseFloat(quantity);
    if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0) {
      toast.error("Quantity must be greater than 0");
      setIsSubmitting(false);
      return;
    }

    // An emptied discount box means no discount: send 0 so a discount the item
    // already had is removed rather than left in place.
    const result = await updateBookingItem(item.id, {
      description: trimmedDescription,
      quantity: parsedQuantity,
      unit_price: parseFloat(unitPrice),
      discount_value: discountValue.trim() === "" ? 0 : parseFloat(discountValue),
      discount_type: discountType,
      notes: notes || null,
    });

    setIsSubmitting(false);

    if (result.error) {
      toast.error(`Error: ${result.error}`);
    } else {
      if (result.warning) toast.warning(result.warning, { duration: 12000 });
      onSuccess();
      onClose();
    }
  };

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Edit Item"
      mobileFullscreen
      footer={
        <>
          <Button type="button" onClick={onClose} variant="secondary">
            Cancel
          </Button>
          <Button type="submit" form="pb-edit-item-form" variant="primary" loading={isSubmitting}>
            Save Changes
          </Button>
        </>
      }
    >
      <form id="pb-edit-item-form" onSubmit={withSubmitErrorToast(handleSubmit)} className="space-y-4">
        {/* Contracts and invoices print a room, package or supplier under its own
            record's name, so only free-text lines can be renamed here. */}
        <Field
          label="Description"
          hint={
            item.item_type === "other"
              ? undefined
              : "Rooms, catering and suppliers keep the name from their own record. Put anything specific to this booking in Notes."
          }
        >
          <Input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            readOnly={item.item_type !== "other"}
            maxLength={200}
            required
          />
        </Field>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Quantity">
            <Input
              type="number"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              min={item.item_type === "catering" ? "1" : "0.01"}
              step={item.item_type === "catering" ? "1" : "0.01"}
              required
            />
          </Field>

          <Field label="Unit Price (£)">
            <Input
              type="number"
              value={unitPrice}
              onChange={(e) => setUnitPrice(e.target.value)}
              min="0"
              step="0.01"
              required
            />
          </Field>
        </div>

        <Fieldset legend="Discount (optional)">
          <div className="flex gap-2">
            <Input
              type="number"
              value={discountValue}
              onChange={(e) => setDiscountValue(e.target.value)}
              min="0"
              step={discountType === "percent" ? "1" : "0.01"}
              max={discountType === "percent" ? "100" : undefined}
              placeholder="0"
              aria-label="Discount amount"
              className="flex-1"
            />
            <Select
              value={discountType}
              aria-label="Discount type"
              onChange={(e) =>
                setDiscountType(e.target.value as "percent" | "fixed")
              }
              className="w-20"
            >
              <option value="percent">%</option>
              <option value="fixed">£</option>
            </Select>
          </div>
        </Fieldset>

        <Field label="Notes (optional)">
          <Textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={2}
            placeholder="e.g., Special pricing agreement, discount reason, etc."
          />
        </Field>

        <div className="bg-surface-2 p-3 rounded-default">
          <div className="flex justify-between text-sm">
            <span className="text-text-muted">Line Total:</span>
            <span className="font-semibold text-text">
              {formatMoney(calculateLineTotal())}
            </span>
          </div>
        </div>

      </form>
    </Modal>
  );
}
