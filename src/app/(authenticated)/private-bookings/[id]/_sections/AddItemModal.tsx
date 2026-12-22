"use client";

import { useState, useEffect, useCallback } from "react";
import { addBookingItem, getVenueSpaces, getCateringPackages, getVendors, getVendorRate } from '@/app/actions/privateBookingActions';
import type { CateringPackage, VenueSpace, Vendor } from "@/types/private-bookings";
import { Button, Field, Fieldset, Input, Modal, Segmented, Select, Textarea, toast } from '@/ds';
import { ITEM_TYPE_OPTIONS, withSubmitErrorToast, sanitizeMoneyString } from './shared';

export interface AddItemModalProps {
  open: boolean;
  onClose: () => void;
  bookingId: string;
  onItemAdded: () => void;
}

export function AddItemModal({
  open: isOpen,
  onClose,
  bookingId,
  onItemAdded,
}: AddItemModalProps) {
  const [itemType, setItemType] = useState<
    "space" | "catering" | "vendor" | "electricity" | "other"
  >("space");
  const [spaces, setSpaces] = useState<VenueSpace[]>([]);
  const [packages, setPackages] = useState<CateringPackage[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [selectedItem, setSelectedItem] = useState<
    VenueSpace | CateringPackage | Vendor | null
  >(null);
  const [quantity, setQuantity] = useState("1");
  const [customDescription, setCustomDescription] = useState("");
  const [customPrice, setCustomPrice] = useState("");
  const [discountAmount, setDiscountAmount] = useState("");
  const [discountType, setDiscountType] = useState<"percent" | "fixed">(
    "percent",
  );
  const [notes, setNotes] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    // Reset form when item type changes
    setSelectedItem(null);
    setCustomDescription("");
    setCustomPrice("");
    setDiscountAmount("");
    setNotes("");

    // Reset quantity for all except electricity (which is always 1)
    if (itemType !== "electricity") {
      setQuantity("1");
    }

    loadOptions();
  }, [itemType]);

  // Vendor rate fallback: when the vendor record carried no usable rate, look it up. Only
  // fills an empty field, so a price staff have typed is never overwritten.
  useEffect(() => {
    if (itemType !== "vendor" || !selectedItem || !("typical_rate" in selectedItem)) {
      return;
    }

    let cancelled = false;
    const hydrateRate = async () => {
      const vendor = selectedItem as Vendor;
      const normalized =
        vendor.typical_rate_normalized ?? sanitizeMoneyString(vendor.typical_rate);

      if (normalized) {
        setCustomPrice((current) => (current !== "" ? current : normalized));
        return;
      }

      try {
        const rateResult = await getVendorRate(vendor.id);
        if (cancelled) return;
        const remoteRate = rateResult.data?.typical_rate_normalized ?? null;
        setCustomPrice((current) => (current !== "" ? current : (remoteRate ?? "")));
      } catch {
        // The rate is only a pre-fill; staff can still type the price.
      }
    };

    hydrateRate();
    return () => {
      cancelled = true;
    };
  }, [itemType, selectedItem]);

  // Set quantity to 1 for total_value items
  useEffect(() => {
    if (
      itemType === "catering" &&
      selectedItem &&
      "pricing_model" in selectedItem &&
      selectedItem.pricing_model === "total_value"
    ) {
      setQuantity("1");
    }
  }, [selectedItem, itemType]);

  const loadOptions = useCallback(async () => {
    try {
      if (itemType === "space") {
        const result = await getVenueSpaces();
        if (result.data) setSpaces(result.data);
      } else if (itemType === "catering") {
        const result = await getCateringPackages();
        if (result.data) setPackages(result.data);
      } else if (itemType === "vendor") {
        const result = await getVendors();
        if (result.data) setVendors(result.data);
      }
    } catch {
      // A failed option list leaves the picker empty; reopening the dialog loads it again.
      return;
    }
    if (itemType === "electricity") {
      // Electricity is a fixed charge, no options to load
      setCustomDescription("Additional Electricity Supply");
      setCustomPrice("25");
      setQuantity("1");
    }
  }, [itemType]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);

    const hasCustomPrice = customPrice.trim() !== "";
    let description = customDescription;
    let unitPrice = hasCustomPrice ? parseFloat(customPrice) || 0 : 0;

    if (itemType === "electricity") {
      // Electricity has fixed values
      description = "Additional Electricity Supply";
      unitPrice = 25;
    } else if (itemType !== "other" && selectedItem) {
      if (itemType === "space" && "rate_per_hour" in selectedItem) {
        description = selectedItem.name;
        unitPrice = selectedItem.rate_per_hour;
      } else if (itemType === "catering" && "cost_per_head" in selectedItem) {
        description = selectedItem.name;
        // For total_value items, use the custom price entered by the user
        if (
          "pricing_model" in selectedItem &&
          selectedItem.pricing_model === "total_value"
        ) {
          unitPrice = parseFloat(customPrice) || selectedItem.cost_per_head;
        } else {
          unitPrice = selectedItem.cost_per_head;
        }
      } else if (itemType === "vendor" && "service_type" in selectedItem) {
        description = `${selectedItem.name} (${selectedItem.service_type})`;
        // The Unit Price field is required for vendor items, so only fall back to
        // the vendor's typical rate when the user left it blank. Overwriting it
        // with 0 here silently discarded the price they were made to type.
        if (!hasCustomPrice) {
          const typicalRate =
            "typical_rate_normalized" in selectedItem
              ? selectedItem.typical_rate_normalized
              : undefined;
          unitPrice = parseFloat(String(typicalRate ?? selectedItem.typical_rate ?? "")) || 0;
        }
      }
    }

    const parsedQuantity = Number.parseFloat(quantity);
    if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0) {
      toast.error("Quantity must be greater than 0");
      setIsSubmitting(false);
      return;
    }

    // For total_value pricing model, quantity should be 1
    const finalQuantity =
      itemType === "catering" &&
      selectedItem &&
      "pricing_model" in selectedItem &&
      selectedItem.pricing_model === "total_value"
        ? 1
        : parsedQuantity;

    const data = {
      booking_id: bookingId,
      item_type: itemType === "electricity" ? "other" : itemType, // Store electricity as 'other' type
      space_id: itemType === "space" ? selectedItem?.id : null,
      package_id: itemType === "catering" ? selectedItem?.id : null,
      vendor_id: itemType === "vendor" ? selectedItem?.id : null,
      description,
      quantity: finalQuantity,
      unit_price: unitPrice,
      discount_value: discountAmount ? parseFloat(discountAmount) : undefined,
      discount_type: discountAmount ? discountType : undefined,
      notes: notes || null,
    };

    const result = await addBookingItem(data);

    if (result.success) {
      // Saved, but the balance status did not update: say so, plainly.
      if (result.warning) toast.warning(result.warning, { duration: 12000 });
      onItemAdded();
      onClose();
      // Reset form
      setSelectedItem(null);
      setQuantity("1");
      setCustomDescription("");
      setCustomPrice("");
      setDiscountAmount("");
      setNotes("");
    } else {
      toast.error(result.error ?? "Failed to add the item.");
    }

    setIsSubmitting(false);
  };

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Add Item"
      size="lg"
      footer={
        <>
          <Button type="button" onClick={onClose} variant="secondary">
            Cancel
          </Button>
          <Button type="submit" form="pb-add-item-form" variant="primary" loading={isSubmitting}>
            Add Item
          </Button>
        </>
      }
    >
      <form id="pb-add-item-form" onSubmit={withSubmitErrorToast(handleSubmit)} className="space-y-4">
        {/* Item Type Selection */}
        <Fieldset legend="Item Type">
          <Segmented
            aria-label="Item type"
            options={ITEM_TYPE_OPTIONS}
            value={itemType}
            onChange={(id) =>
              setItemType(id as "space" | "catering" | "vendor" | "electricity" | "other")
            }
            className="flex-wrap"
          />
        </Fieldset>

        {/* Item Selection */}
        {itemType !== "other" && itemType !== "electricity" && (
          <Field
            label={`Select ${itemType === "space" ? "Space" : itemType === "catering" ? "Package" : "Vendor"}`}
          >
            <Select
              value={selectedItem?.id || ""}
              onChange={(e) => {
                const items =
                  itemType === "space"
                    ? spaces
                    : itemType === "catering"
                      ? packages
                      : vendors;
                const item = items.find((i) => i.id === e.target.value);
                setSelectedItem(item || null);

                // Picking a vendor fills Unit Price from its typical rate. A vendor with no
                // rate leaves the field for staff to type.
                if (!item) {
                  setCustomPrice("");
                } else if (itemType === "vendor" && "typical_rate" in item) {
                  const rate = sanitizeMoneyString(item.typical_rate);
                  if (rate) setCustomPrice(rate);
                }
              }}
              required
            >
              <option value="">Select...</option>
              {(itemType === "space"
                ? spaces
                : itemType === "catering"
                  ? packages
                  : vendors
              ).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                  {itemType === "space" &&
                    "rate_per_hour" in item &&
                    ` (£${item.rate_per_hour}/hr)`}
                  {itemType === "catering" &&
                    "cost_per_head" in item &&
                    (item.pricing_model === "total_value"
                      ? ` (£${item.cost_per_head} total)`
                      : ` (£${item.cost_per_head}/person)`)}
                  {itemType === "vendor" &&
                    "service_type" in item &&
                    item.service_type &&
                    ` - ${item.service_type}`}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {/* Custom Description (for 'other' and 'electricity' items) */}
        {(itemType === "other" || itemType === "electricity") && (
          <Field label="Description">
            <Input
              type="text"
              value={customDescription}
              onChange={(e) => setCustomDescription(e.target.value)}
              required
              readOnly={itemType === "electricity"}
            />
          </Field>
        )}

        {/* Quantity and Price - Different layouts based on pricing model */}
        {itemType === "catering" &&
        selectedItem &&
        "pricing_model" in selectedItem &&
        selectedItem.pricing_model === "total_value" ? (
          // Total Value Layout - Single price field
          <Field label="Total Price (£)">
            <Input
              type="number"
              value={customPrice || selectedItem.cost_per_head || ""}
              onChange={(e) => setCustomPrice(e.target.value)}
              step="0.01"
              min="0"
              required
              placeholder="Enter total price"
            />
          </Field>
        ) : (
          // Standard Layout - Quantity and Unit Price
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field
              label={itemType === "catering" ? "Number of Guests" : "Quantity"}
            >
              <Input
                type="number"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                min={itemType === "catering" ? "1" : "0.01"}
                step={itemType === "catering" ? "1" : "0.01"}
                required
                readOnly={itemType === "electricity"}
              />
            </Field>
            <Field label="Unit Price (£)">
              <Input
                type="number"
                value={
                  customPrice ||
                  (selectedItem &&
                    (itemType === "space" && "rate_per_hour" in selectedItem
                      ? selectedItem.rate_per_hour
                      : itemType === "catering" &&
                          "cost_per_head" in selectedItem
                        ? selectedItem.cost_per_head
                        : "")) ||
                  ""
                }
                onChange={(e) => setCustomPrice(e.target.value)}
                step="0.01"
                min="0"
                required={
                  itemType === "other" ||
                  itemType === "vendor" ||
                  itemType === "electricity"
                }
                readOnly={
                  (itemType !== "other" &&
                    itemType !== "vendor" &&
                    !!selectedItem) ||
                  itemType === "electricity"
                }
              />
            </Field>
          </div>
        )}

        {/* Discount */}
        <Fieldset legend="Discount (optional)">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              type="number"
              value={discountAmount}
              onChange={(e) => setDiscountAmount(e.target.value)}
              placeholder="Amount"
              aria-label="Discount amount"
              min="0"
              step="0.01"
            />
            <Select
              value={discountType}
              aria-label="Discount type"
              onChange={(e) =>
                setDiscountType(e.target.value as "percent" | "fixed")
              }
            >
              <option value="percent">Percentage (%)</option>
              <option value="fixed">Fixed Amount (£)</option>
            </Select>
          </div>
        </Fieldset>

        {/* Notes */}
        <Field label="Notes (optional)">
          <Textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={2}
          />
        </Field>

      </form>
    </Modal>
  );
}
