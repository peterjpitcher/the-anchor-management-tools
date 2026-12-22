"use client";

import { DndContext, type DragEndEvent, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import type { PrivateBookingItem } from "@/types/private-bookings";
import { Button, Card, CardBody, CardHeader, Empty, Icon } from '@/ds';
import { formatMoney } from './shared';
import { SortableBookingItem } from './SortableBookingItem';

interface BookingItemsSectionProps {
  items: PrivateBookingItem[];
  canEdit: boolean;
  /** False without view_pricing (or when the server removed the money): no prices, no Add or Edit. */
  showPrices: boolean;
  isReordering: boolean;
  setShowAddItemModal: (open: boolean) => void;
  handleDragEnd: (event: DragEndEvent) => void;
  setEditingItem: (item: PrivateBookingItem | null) => void;
  setShowEditItemModal: (open: boolean) => void;
  setDeleteConfirm: (itemId: string | null) => void;
}

const getItemIcon = (type: string) => {
  switch (type) {
    case "space":
      return <Icon name="mapPin" size={20} className="block" />;
    case "catering":
      return <Icon name="sparkles" size={20} className="block" />;
    case "vendor":
      return <Icon name="users" size={20} className="block" />;
    default:
      return <Icon name="clipboardList" size={20} className="block" />;
  }
};

/** The booking's items, in their order; staff who can edit drag to reorder. */
export function BookingItemsSection({
  items,
  canEdit,
  showPrices,
  isReordering,
  setShowAddItemModal,
  handleDragEnd,
  setEditingItem,
  setShowEditItemModal,
  setDeleteConfirm,
}: BookingItemsSectionProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  return (
    <Card>
      <CardHeader
        title="Booking Items"
        action={
          // Adding an item means setting its price, so it needs pricing access too.
          canEdit && showPrices ? (
            <div className="flex items-center gap-3">
              {isReordering && (
                <span className="text-xs text-text-muted">Saving order…</span>
              )}
              <Button
                onClick={() => setShowAddItemModal(true)}
                size="sm"
                variant="primary"
                icon={<Icon name="plus" size={16} />}
              >
                Add Item
              </Button>
            </div>
          ) : undefined
        }
      />
        {items.length === 0 ? (
          <Empty
            size="sm"
            icon={<Icon name="clipboardList" size={48} />}
            title="No items yet"
            description={
              canEdit && showPrices
                ? "Build this booking with Add Item."
                : "Items will appear here once added."
            }
          />
        ) : (
          <CardBody>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={items.map((item) => item.id)}
              strategy={verticalListSortingStrategy}
            >
              <div className="space-y-4">
                {items.map((item) => (
                  <SortableBookingItem
                    key={item.id}
                    item={item}
                    getItemIcon={getItemIcon}
                    formatMoney={formatMoney}
                    canEdit={canEdit}
                    showPrices={showPrices}
                    onEdit={(current) => {
                      setEditingItem(current);
                      setShowEditItemModal(true);
                    }}
                    onDelete={(id) => setDeleteConfirm(id)}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
          </CardBody>
        )}
    </Card>
  );
}
