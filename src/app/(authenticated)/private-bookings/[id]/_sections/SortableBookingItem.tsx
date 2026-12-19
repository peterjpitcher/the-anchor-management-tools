"use client";

import { type ReactNode } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { PrivateBookingItem } from "@/types/private-bookings";
import { Icon, IconButton } from '@/ds';

export interface SortableBookingItemProps {
  item: PrivateBookingItem
  getItemIcon: (type: string) => ReactNode
  onEdit: (item: PrivateBookingItem) => void
  onDelete: (itemId: string) => void
  formatMoney: (value: unknown) => string
  canEdit: boolean
  /** False without view_pricing: no prices, and no editing (the form would save £0 over them). */
  showPrices: boolean
}

export function SortableBookingItem({
  item,
  getItemIcon,
  onEdit,
  onDelete,
  formatMoney,
  canEdit,
  showPrices,
}: SortableBookingItemProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: item.id, disabled: !canEdit })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    touchAction: 'manipulation' as const,
  }

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`flex items-start justify-between border-b border-border pb-4 last:border-0 ${
        isDragging ? 'bg-surface shadow-default rounded-default' : ''
      }`}
    >
      <div className="flex items-start space-x-3 flex-1">
        {canEdit && (
          <IconButton
            type="button"
            size="sm"
            label="Reorder booking item"
            icon={<Icon name="menu" size={20} />}
            className="text-text-muted cursor-grab active:cursor-grabbing"
            {...attributes}
            {...listeners}
          />
        )}
        <div className="text-text-subtle pt-1">
          {getItemIcon(item.item_type)}
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium text-text">
            {item.description}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-text-muted">
            <span>Qty: {item.quantity}</span>
            {showPrices && <span>{formatMoney(item.unit_price)} each</span>}
            {showPrices && !!item.discount_value && item.discount_value > 0 && (
              <>
                <span className="text-success-fg">
                  -
                  {item.discount_type === 'percent'
                    ? `${item.discount_value}%`
                    : `${formatMoney(item.discount_value)}`}
                </span>
                {item.discount_value === 100 && item.discount_type === 'percent' && (
                  <span className="text-text-soft line-through">
                    (was {formatMoney(item.quantity * item.unit_price)})
                  </span>
                )}
              </>
            )}
          </div>
          {item.notes && (
            <p className="mt-1 text-sm text-text-muted">
              {item.notes}
            </p>
          )}
        </div>
      </div>
      <div className="flex items-center space-x-2">
        {showPrices && (
          <span className="text-base font-semibold text-text">
            {formatMoney(item.line_total)}
          </span>
        )}
        {canEdit && (
          <>
            {showPrices && (
              <IconButton
                onClick={() => onEdit(item)}
                size="sm"
                label="Edit item"
                title="Edit item"
                type="button"
                icon={<Icon name="edit" size={16} />}
                className="text-text-muted"
              />
            )}
            <IconButton
              onClick={() => onDelete(item.id)}
              size="sm"
              label="Delete item"
              title="Delete item"
              type="button"
              icon={<Icon name="trash" size={16} />}
              className="text-danger hover:text-danger-fg"
            />
          </>
        )}
      </div>
    </div>
  )
}
