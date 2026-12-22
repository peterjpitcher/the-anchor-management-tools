"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { formatDateFull, getTodayIsoDate } from "@/lib/dateUtils";
import { isBookingDateTbd } from "@/lib/private-bookings/tbd-detection";
import { paperworkWarning } from "@/lib/private-bookings/paperwork";
import { contractOutOfDate, type ContractTermsItem } from "@/lib/private-bookings/contract-terms";
import { DATE_TBD_NOTE } from "@/services/private-bookings/types";
import type { DragEndEvent } from "@dnd-kit/core";
import { arrayMove } from "@dnd-kit/sortable";
import { deleteBookingItem, reorderBookingItems, createDepositPaymentOrder, captureDepositPayment, resendCalendarInvite, getBookingPortalLink, revokeBookingPortalLinks, sendDepositPaymentLink, editPrivateBookingPayment, sendBookingContract } from '@/app/actions/privateBookingActions';
import type { PrivateBookingWithDetails, PrivateBookingItem, PrivateBookingPayment, PaymentHistoryEntry, DepositRefundEntry } from "@/types/private-bookings";
import PaymentHistoryTable from './PaymentHistoryTable';
import { ConfirmDepositPanel } from './ConfirmDepositPanel';
import { HireReadinessPanel } from './HireReadinessPanel';
import { CloseOutPanel } from './CloseOutPanel';
import { NextStepBar, type NextStepControl } from './NextStepBar';
import type { NextStep, NextStepActionKind } from '@/services/private-bookings/next-step';
import { HireNightPanel } from './HireNightPanel';
import { KitchenLoadEditor, type KitchenLoadSummary } from '@/components/kitchen/KitchenLoadEditor';
import { setPrivateBookingKitchenLoad } from '@/app/actions/kitchen-load';
import type { HireReadinessView } from '@/services/private-bookings/readiness';
import type { HireNightView } from '@/services/private-bookings/night-clashes';
import { Alert, Badge, Button, Card, CardBody, CardHeader, Checkbox, ConfirmDialog, Dropdown, DropdownItem, CustomerLink, Icon, IconButton, Input, LinkButton, Modal, PageLayout, Textarea, toast } from '@/ds';
import { generatePrivateBookingInvoice, previewPrivateBookingInvoice, retryPrivateBookingInvoiceEmail, cancelPrivateBookingInvoice, type DepositTreatment, type PrivateBookingInvoicePreview } from '@/app/actions/privateBookingInvoice';
import { RefundHistoryTable } from '@/components/features/invoices/RefundHistoryTable';
import { RecordLockBanner, RecordLockControl, WaiverRiskPanel, SuppliersPanel, DeductionsPanel, ComplaintsPanel } from '@/components/private-bookings/WorkflowPanels';
import { computeBookingMoney } from '@/lib/private-bookings/vat';
import { refundStillOwed } from '@/lib/private-bookings/refund-due';
import { PrivateBookingBilling } from '@/components/private-bookings/PrivateBookingBilling';
import { PrivateBookingReceiptPanel } from '@/components/private-bookings/PrivateBookingReceiptPanel';
import { privateBookingPaymentTextClass, privateBookingPaymentTone, type PrivateBookingPaymentState } from '../_shared/status-ui';
import { PB_BACK_TO_LIST, PB_DETAIL_NAV, privateBookingContractHref } from '../_shared/nav';
import { BookingSigningPanel } from '@/components/features/signing/BookingSigningPanel';
import { BookingSuppliersPanel } from '@/components/features/signing/CommercialSigningPanels';
import { toNumber, normalizeItem, normalizeBooking, formatMoney } from './_sections/shared';
import dynamic from "next/dynamic";
import { PaymentModal } from "./_sections/PaymentModal";
import { EventDetailsSection } from "./_sections/EventDetailsSection";
import { BookingItemsSection } from "./_sections/BookingItemsSection";
import { NotesSection } from "./_sections/NotesSection";
import { QuickBookingUpdateSection } from "./_sections/QuickBookingUpdateSection";
import { BookingInfoSection } from "./_sections/BookingInfoSection";
import { AuditTrailSection } from "./_sections/AuditTrailSection";
import { useOpenedOnce } from "./_sections/useOpenedOnce";

const StatusModal = dynamic(() => import("./_sections/StatusModal").then((mod) => mod.StatusModal), { ssr: false });
const AddItemModal = dynamic(() => import("./_sections/AddItemModal").then((mod) => mod.AddItemModal), { ssr: false });
const DiscountModal = dynamic(() => import("./_sections/DiscountModal").then((mod) => mod.DiscountModal), { ssr: false });
const EditItemModal = dynamic(() => import("./_sections/EditItemModal").then((mod) => mod.EditItemModal), { ssr: false });
const RecordContractAcceptanceModal = dynamic(
  () => import("@/components/features/signing/RecordContractAcceptanceModal").then((mod) => mod.RecordContractAcceptanceModal),
  { ssr: false },
);
const InvoiceBookingModal = dynamic(() => import("./InvoiceBookingModal").then((mod) => mod.InvoiceBookingModal), { ssr: false });
const RefundDialog = dynamic(
  () => import("@/components/features/invoices/RefundDialog").then((mod) => mod.RefundDialog),
  { ssr: false },
);

interface PrivateBookingDetailClientProps {
  bookingId: string;
  initialBooking: PrivateBookingWithDetails | null;
  permissions: {
    canEdit: boolean;
    canDelete: boolean;
    canManageDeposits: boolean;
    canSendSms: boolean;
    canManageSpaces: boolean;
    canManageCatering: boolean;
    canManageVendors: boolean;
    canEditPayments: boolean;
    canRefund: boolean;
    /** Invoicing is super_admin only; the server action re-checks it. */
    canInvoice: boolean;
    canViewPricing?: boolean;
  };
  paymentHistory: PaymentHistoryEntry[];
  /** Completed and pending deposit refunds, loaded by the page with the payment history. */
  depositRefunds: DepositRefundEntry[];
  /**
   * Set by the page: whether the deposit is still to be confirmed, and the deadline confirming it would set.
   */
  depositConfirmation?: { awaiting: boolean; holdExpiryPreview: string | null };
  /** Rooms, guest count and a paid deposit that did not confirm the booking (BK-005, BK-007). */
  hireReadiness?: HireReadinessView | null;
  /** True when the page could not check the rooms. */
  hireReadinessError?: boolean;
  /** Diners, event seats and events in the hire's rooms that night (BK-070, BK-071, D24). */
  hireNight?: HireNightView | null;
  /** True when the page could not check the night. */
  hireNightError?: boolean;
  /** The covers the kitchen counts for this hire (D29, BK-072). */
  kitchen?: KitchenLoadSummary | null;
  /** True when the page could not read the kitchen covers. */
  kitchenError?: boolean;
  /** Managers may allow more guests than the rooms hold (gm_override). */
  canOverrideCapacity?: boolean;
  /** What the booking needs next, worked out on the server for the Next step bar. */
  nextStep?: NextStep | null;
  initialError?: string | null;
}

export default function PrivateBookingDetailClient({
  bookingId,
  initialBooking,
  permissions,
  paymentHistory,
  depositRefunds,
  depositConfirmation,
  hireReadiness,
  hireReadinessError,
  hireNight,
  hireNightError,
  kitchen,
  kitchenError,
  canOverrideCapacity,
  nextStep,
  initialError,
}: PrivateBookingDetailClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [booking, setBooking] = useState<PrivateBookingWithDetails | null>(() =>
    initialBooking ? normalizeBooking(initialBooking) : null,
  );
  const [items, setItems] = useState<PrivateBookingItem[]>(() =>
    (initialBooking?.items || []).map(normalizeItem),
  );
  const [pageError, setPageError] = useState<string | null>(initialError ?? null);
  const [isReordering, setIsReordering] = useState(false);
  const [showDepositModal, setShowDepositModal] = useState(false);
  const [showFinalModal, setShowFinalModal] = useState(false);
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [showAddItemModal, setShowAddItemModal] = useState(false);
  const [showDiscountModal, setShowDiscountModal] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [showEditItemModal, setShowEditItemModal] = useState(false);
  const [editingItem, setEditingItem] = useState<PrivateBookingItem | null>(
    null,
  );
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [sendingCalendarInvite, setSendingCalendarInvite] = useState(false);
  // SOP §11: contract + terms are emailed to the customer before payment
  const [sendingContract, setSendingContract] = useState(false);
  const [downloadingContract, setDownloadingContract] = useState(false);
  const [invoiceModalOpen, setInvoiceModalOpen] = useState(false);
  const [invoicePreview, setInvoicePreview] = useState<PrivateBookingInvoicePreview | null>(null);
  const [invoicePreviewLoading, setInvoicePreviewLoading] = useState(false);
  const [invoiceSending, setInvoiceSending] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const [invoiceBlocked, setInvoiceBlocked] = useState(false);
  const [retryingInvoiceEmail, setRetryingInvoiceEmail] = useState(false);
  const [showCancelInvoiceModal, setShowCancelInvoiceModal] = useState(false);
  const [cancelInvoiceReason, setCancelInvoiceReason] = useState('');
  const [cancellingInvoice, setCancellingInvoice] = useState(false);
  // PayPal deposit state
  const [paypalDepositLoading, setPaypalDepositLoading] = useState(false);
  const [paypalCaptureHandled, setPaypalCaptureHandled] = useState(false);
  const [sendingDepositLink, setSendingDepositLink] = useState(false);
  // Inline deposit amount edit state
  const [editingDeposit, setEditingDeposit] = useState(false);
  const [editDepositAmount, setEditDepositAmount] = useState('');
  const [savingDeposit, setSavingDeposit] = useState(false);
  // SOP §12: reducing the deposit below £250 needs a recorded GM reason;
  // £0 needs an explicit GM waiver plus reason.
  const [depositEditReason, setDepositEditReason] = useState('');
  const [depositWaiveConfirmed, setDepositWaiveConfirmed] = useState(false);
  // Share portal link state
  const [isCopyingLink, setIsCopyingLink] = useState(false);
  // BK-204: switch off every booking page link the guest has had, and copy a new one.
  const [showRevokeLinksModal, setShowRevokeLinksModal] = useState(false);
  const [revokingLinks, setRevokingLinks] = useState(false);
  // SOP workflow panels: bump to force suppliers/deductions/complaints reloads
  const [workflowRefreshKey, setWorkflowRefreshKey] = useState(0);
  const refreshWorkflow = useCallback(() => {
    setWorkflowRefreshKey((key) => key + 1);
    router.refresh();
  }, [router]);


  useEffect(() => {
    if (!initialBooking) {
      setBooking(null);
      setItems([]);
      return;
    }
    const normalized = normalizeBooking(initialBooking);
    setBooking(normalized);
    setItems(normalized.items || []);
  }, [initialBooking]);

  useEffect(() => {
    setPageError(initialError ?? null);
  }, [initialError]);

  const {
    canEdit,
    canDelete,
    canManageDeposits,
    canManageSpaces,
    canManageCatering,
    canManageVendors,
    canEditPayments,
    canRefund,
    canInvoice,
    canViewPricing,
  } = permissions;
  // Prices, totals, the deposit, payments and refunds show only with view_pricing (owner decision,
  // 19 December 2026). The server already removed them (pricing_hidden); this keeps the empty
  // money sections off the page.
  const pricingVisible = canViewPricing === true && booking?.pricing_hidden !== true;

  // Refund dialog state
  const [showRefundDialog, setShowRefundDialog] = useState(false);
  // The Next step bar opens controls that live further down: the contract acceptance dialog, and
  // the Confirm Deposit dialog (which opens when this count goes up).
  const [showAcceptanceModal, setShowAcceptanceModal] = useState(false);
  const acceptanceOpenedOnce = useOpenedOnce(showAcceptanceModal);
  const [confirmDepositRequest, setConfirmDepositRequest] = useState(0);
  // The rarely used dialogs load their code the first time they open, and stay mounted after.
  const statusModalOpened = useOpenedOnce(showStatusModal);
  const addItemModalOpened = useOpenedOnce(showAddItemModal);
  const discountModalOpened = useOpenedOnce(showDiscountModal);
  const refundDialogOpened = useOpenedOnce(showRefundDialog);
  const invoiceModalOpened = useOpenedOnce(invoiceModalOpen);

  // From the server-loaded refunds, so the badge, the Process Refund button and the payment history
  // all change together when router.refresh() follows a refund. These were fetched once per booking
  // in client state, which left the page showing the deposit as still held until a manual reload.
  const refundTotals = useMemo(
    () => ({
      totalRefunded: depositRefunds
        .filter((refund) => refund.status === 'completed')
        .reduce((sum, refund) => sum + refund.amount, 0),
      totalPending: depositRefunds
        .filter((refund) => refund.status === 'pending')
        .reduce((sum, refund) => sum + refund.amount, 0),
    }),
    [depositRefunds],
  );

  // One reload path after every change: router.refresh() re-runs the server page, and the effect
  // above copies the new booking into state. The old extra client fetch loaded everything twice
  // and flashed a loading screen.
  const refreshBooking = useCallback(() => {
    if (!bookingId) {
      return;
    }
    router.refresh();
  }, [bookingId, router]);

  // Handle PayPal return URL: capture the payment when PayPal redirects back
  useEffect(() => {
    const paypalReturn = searchParams.get('paypal_return');
    // PayPal returns the order ID in the 'token' query parameter
    const orderId = searchParams.get('token') || searchParams.get('order_id');

    if (paypalReturn !== 'deposit' || !orderId || paypalCaptureHandled) {
      return;
    }

    setPaypalCaptureHandled(true);

    // Clean URL params immediately to prevent re-runs on navigation
    const cleanUrl = `/private-bookings/${bookingId}`;
    router.replace(cleanUrl, { scroll: false });

    (async () => {
      try {
        const result = await captureDepositPayment(bookingId, orderId);
        if (result.success) {
          if (result.warning) {
            toast.warning(result.warning, { duration: 15000 });
          } else {
            toast.success('Deposit payment received successfully.');
          }
          refreshBooking();
        } else {
          toast.error(result.error || 'Failed to confirm deposit payment. Please contact support.');
        }
      } catch (_err) {
        toast.error('An unexpected error occurred confirming your payment. Please contact support.');
      }
    })();
  }, [searchParams]); // intentionally depends only on searchParams: runs once on return from PayPal

  const handlePaypalDeposit = useCallback(async () => {
    if (paypalDepositLoading) return;
    setPaypalDepositLoading(true);
    try {
      const result = await createDepositPaymentOrder(bookingId);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      if (result.approveUrl) {
        window.location.href = result.approveUrl;
      }
    } catch (_err) {
      toast.error('Failed to create PayPal payment link. Please try again.');
    } finally {
      setPaypalDepositLoading(false);
    }
  }, [bookingId, paypalDepositLoading]);

  const handleSendDepositLink = useCallback(async () => {
    if (sendingDepositLink) return;
    setSendingDepositLink(true);
    try {
      const result = await sendDepositPaymentLink(bookingId);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success('Payment link sent to customer');
    } catch (_err) {
      toast.error('Failed to send payment link. Please try again.');
    } finally {
      setSendingDepositLink(false);
    }
  }, [bookingId, sendingDepositLink]);

  const handleSaveDepositAmount = useCallback(async () => {
    if (savingDeposit) return;
    const nextAmount = Number(editDepositAmount);
    const trimmedReason = depositEditReason.trim();
    // SOP §12: reductions below the £250 standard need a recorded reason;
    // £0 needs an explicit GM waiver plus reason.
    if (Number.isFinite(nextAmount) && nextAmount === 0) {
      if (!depositWaiveConfirmed) {
        toast.error('Please confirm the deposit waiver (GM approved)');
        return;
      }
      if (!trimmedReason) {
        toast.error('Please record the reason for waiving the deposit');
        return;
      }
    } else if (Number.isFinite(nextAmount) && nextAmount > 0 && nextAmount < 250 && !trimmedReason) {
      toast.error('Please record the reason for the reduced deposit (GM discretion)');
      return;
    }
    setSavingDeposit(true);
    try {
      const formData = new FormData();
      formData.set('bookingId', bookingId);
      formData.set('type', 'deposit');
      formData.set('amount', editDepositAmount);
      formData.set('method', booking?.deposit_payment_method ?? 'cash');
      if (Number.isFinite(nextAmount) && nextAmount === 0) {
        formData.set('waived', 'true');
        formData.set('waived_reason', trimmedReason);
      } else if (Number.isFinite(nextAmount) && nextAmount > 0 && nextAmount < 250) {
        formData.set('reduction_reason', trimmedReason);
      }
      const result = await editPrivateBookingPayment(formData);
      if (result.success) {
        if (result.warning) {
          // Waived, but the booking stayed a draft: say why (D24, review BK-066).
          toast.warning(result.warning, { duration: 15000 });
        } else {
          toast.success(Number.isFinite(nextAmount) && nextAmount <= 0
            ? 'Booking confirmed with no deposit required'
            : 'Deposit amount updated');
        }
        setEditingDeposit(false);
        router.refresh();
      } else {
        toast.error(result.error ?? 'Failed to update deposit amount');
      }
    } catch {
      toast.error('Failed to update deposit amount');
    } finally {
      setSavingDeposit(false);
    }
  }, [bookingId, editDepositAmount, savingDeposit, depositEditReason, depositWaiveConfirmed, booking?.deposit_payment_method, router]);

  const handleResendCalendarInvite = useCallback(async () => {
    if (!bookingId || sendingCalendarInvite) return;
    setSendingCalendarInvite(true);
    try {
      const result = await resendCalendarInvite(bookingId);
      if (result.success) {
        toast.success('Calendar invite sent successfully');
      } else {
        toast.error(result.error || 'Failed to send calendar invite');
      }
    } finally {
      setSendingCalendarInvite(false);
    }
  }, [bookingId, sendingCalendarInvite]);

  const handleOpenInvoiceModal = useCallback(async () => {
    if (!bookingId) return;
    setInvoiceModalOpen(true);
    setInvoiceError(null);
    setInvoiceBlocked(false);
    setInvoicePreview(null);
    setInvoicePreviewLoading(true);
    try {
      const result = await previewPrivateBookingInvoice(bookingId);
      if (result.error || !result.preview) {
        setInvoiceError(result.error ?? 'We could not work out the figures for this booking.');
        setInvoiceBlocked(Boolean(result.blocked));
      } else {
        setInvoicePreview(result.preview);
      }
    } finally {
      setInvoicePreviewLoading(false);
    }
  }, [bookingId]);

  const handleConfirmInvoice = useCallback(
    async ({
      depositTreatment,
      reference,
      paypalPaymentsEnabled,
    }: {
      depositTreatment: DepositTreatment;
      reference: string;
      paypalPaymentsEnabled?: boolean;
    }) => {
      if (!bookingId || invoiceSending) return;
      setInvoiceSending(true);
      setInvoiceError(null);
      setInvoiceBlocked(false);
      try {
        const result = await generatePrivateBookingInvoice({
          bookingId,
          depositTreatment,
          reference,
          // Only present on a customer's first invoice, where the dialog asks.
          paypalPaymentsEnabled,
          // Binds this confirmation to the figures that were on screen. If the
          // booking moved underneath the dialog, the send is refused.
          sourceHash: invoicePreview?.sourceHash,
        });

        if (result.error) {
          setInvoiceError(result.error);
          setInvoiceBlocked(Boolean(result.blocked));
          return;
        }

        setInvoiceModalOpen(false);
        if (result.sent && result.warning) {
          // Emailed, but the record of it did not save: the page may still
          // offer Email Invoice, so say plainly not to send it again.
          toast.warning(result.warning, { duration: 12000 });
        } else if (result.sent) {
          toast.success(`Invoice ${result.invoiceNumber} sent`);
        } else {
          toast.error(
            `Invoice ${result.invoiceNumber} was created but the email did not send. Use Email Invoice.`,
          );
        }
        router.refresh();
      } finally {
        setInvoiceSending(false);
      }
    },
    [bookingId, invoiceSending, invoicePreview, router],
  );

  const handleRetryInvoiceEmail = useCallback(async () => {
    if (!bookingId || retryingInvoiceEmail) return;
    setRetryingInvoiceEmail(true);
    try {
      const result = await retryPrivateBookingInvoiceEmail(bookingId);
      if (result.error) {
        toast.error(result.error);
      } else if (result.warning) {
        toast.warning(result.warning, { duration: 12000 });
        router.refresh();
      } else {
        toast.success('Invoice sent');
        router.refresh();
      }
    } finally {
      setRetryingInvoiceEmail(false);
    }
  }, [bookingId, retryingInvoiceEmail, router]);

  const handleCancelInvoice = useCallback(async () => {
    if (!bookingId || cancellingInvoice) return;
    const reason = cancelInvoiceReason.trim();
    if (!reason) {
      toast.error('Give a reason for cancelling this invoice.');
      return;
    }
    setCancellingInvoice(true);
    try {
      const result = await cancelPrivateBookingInvoice(bookingId, reason);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success(
        result.invoiceNumber
          ? `${result.invoiceNumber} cancelled. Change the items, then invoice again.`
          : 'Invoice cancelled. Change the items, then invoice again.',
      );
      setShowCancelInvoiceModal(false);
      setCancelInvoiceReason('');
      router.refresh();
    } finally {
      setCancellingInvoice(false);
    }
  }, [bookingId, cancelInvoiceReason, cancellingInvoice, router]);

  const handleSendContract = useCallback(async () => {
    if (!bookingId || sendingContract) return;
    setSendingContract(true);
    try {
      const result = await sendBookingContract(bookingId);
      if (result.success) {
        toast.success(
          result.foodAgreementIncluded
            ? `Contract v${result.version} and the food agreement sent to the customer, each to sign separately`
            : `Contract v${result.version} sent to the customer to read and sign`
        );
        router.refresh();
      } else {
        toast.error(result.error || 'Failed to send contract');
      }
    } finally {
      setSendingContract(false);
    }
  }, [bookingId, sendingContract, router]);

  // Download the server-rendered contract PDF straight to the browser's downloads.
  // Uses the ?format=pdf route (rendered server-side with fixed A4 / no minimum
  // font size) so the layout is exact regardless of the viewer's print settings.
  const handleDownloadContract = useCallback(async () => {
    if (!bookingId || downloadingContract) return;
    setDownloadingContract(true);
    try {
      const response = await fetch(`/api/private-bookings/contract?bookingId=${bookingId}&format=pdf`);
      if (!response.ok) {
        const message = await response.text().catch(() => '');
        throw new Error(message || 'Failed to generate contract PDF');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      const customerName = (booking?.customer_full_name || booking?.customer_name || 'contract').trim();
      anchor.download = `The Anchor - Private Booking Contract - ${customerName}.pdf`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      toast.success('Contract downloaded');
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to download contract');
    } finally {
      setDownloadingContract(false);
    }
  }, [bookingId, downloadingContract, booking?.customer_full_name, booking?.customer_name, router]);

  const handleCopyPortalLink = useCallback(async () => {
    if (!bookingId || isCopyingLink) return;
    setIsCopyingLink(true);
    try {
      const result = await getBookingPortalLink(bookingId);
      if (result.success && result.url) {
        await navigator.clipboard.writeText(result.url);
        toast.success('Secure booking link copied, ready to paste into WhatsApp');
      } else {
        toast.error(result.error || 'Failed to generate link');
      }
    } catch {
      toast.error('Failed to copy link to clipboard');
    } finally {
      setIsCopyingLink(false);
    }
  }, [bookingId, isCopyingLink]);

  const handleRevokePortalLinks = useCallback(async () => {
    if (!bookingId || revokingLinks) return;
    setRevokingLinks(true);
    try {
      const result = await revokeBookingPortalLinks(bookingId);
      if (!result.success) {
        toast.error(result.error || 'The old links could not be switched off');
        return;
      }
      setShowRevokeLinksModal(false);
      if (!result.url) {
        toast.error(result.error || 'The old links are off, but a new one could not be made');
        return;
      }
      try {
        await navigator.clipboard.writeText(result.url);
        toast.success('Old links switched off. A new link is copied, ready to send to the guest');
      } catch {
        toast.success(`Old links switched off. New link: ${result.url}`);
      }
    } finally {
      setRevokingLinks(false);
    }
  }, [bookingId, revokingLinks]);

  const handleDragEnd = useCallback(async (event: DragEndEvent) => {
    if (!canEdit || isReordering || !bookingId) {
      return;
    }

    const { active, over } = event;

    if (!over || active.id === over.id) {
      return;
    }

    const activeId = String(active.id);
    const overId = String(over.id);

    const oldIndex = items.findIndex((item) => item.id === activeId);
    const newIndex = items.findIndex((item) => item.id === overId);

    if (oldIndex === -1 || newIndex === -1) {
      return;
    }

    const reordered = arrayMove(items, oldIndex, newIndex).map((item, index) => ({
      ...item,
      display_order: index,
    }));

    setItems(reordered);
    setBooking((prev) => (prev ? { ...prev, items: reordered } : prev));
    setIsReordering(true);

    try {
      const result = await reorderBookingItems(bookingId, reordered.map((item) => item.id));

      if (result?.error) {
        toast.error(result.error);
        refreshBooking();
      } else {
        toast.success('Item order updated');
      }
    } catch (error) {
      console.error('Error reordering booking items:', error);
      toast.error('Failed to update item order');
      refreshBooking();
    } finally {
      setIsReordering(false);
    }
  }, [canEdit, isReordering, bookingId, items, refreshBooking]);

  const handleDeleteItem = async (itemId: string) => {
    if (!canEdit) {
      return;
    }
    const result = await deleteBookingItem(itemId);
    if (result.success) {
      if (result.warning) toast.warning(result.warning, { duration: 12000 });
      refreshBooking();
    } else {
      toast.error(result.error ?? "Failed to delete the item.");
    }
    setDeleteConfirm(null);
  };

  const calculateSubtotal = () =>
    items.reduce((sum, item) => sum + toNumber(item.line_total), 0);

  // Calculate the original price before any item-level discounts
  const calculateOriginalTotal = () =>
    items.reduce(
      (sum, item) => sum + toNumber(item.quantity) * toNumber(item.unit_price),
      0,
    );

  // Calculate total item-level discounts
  const calculateItemDiscounts = () =>
    items.reduce((sum, item) => {
      const discountValue = item.discount_value;
      if (discountValue && discountValue > 0) {
        const qty = toNumber(item.quantity);
        const price = toNumber(item.unit_price);
        const originalPrice = qty * price;

        if (item.discount_type === "percent") {
          return sum + originalPrice * (discountValue / 100);
        }

        return sum + discountValue;
      }
      return sum;
    }, 0);

  const calculateTotal = () => {
    const subtotal = calculateSubtotal();
    if (booking?.discount_type === "percent") {
      return subtotal * (1 - (booking.discount_amount || 0) / 100);
    } else if (booking?.discount_type === "fixed") {
      return subtotal - (booking.discount_amount || 0);
    }
    return subtotal;
  };

  // One header for every state, so the title does not jump while the booking loads. Every tab of
  // the booking shows the customer's name.
  const layoutProps = {
    title: booking ? booking.customer_full_name || booking.customer_name : 'Private Booking',
    subtitle: 'Overview: the booking at a glance',
    backButton: PB_BACK_TO_LIST,
    navItems: PB_DETAIL_NAV(bookingId),
  }

  if (!booking) {
    return <PageLayout {...layoutProps} error={pageError ?? "We couldn't find that booking."} />
  }

  const isDateTbd = isBookingDateTbd(booking);
  // Contract or food agreement still unsigned with the event 14 days away or less. A warning
  // only: the signing panel lower down has the actions.
  // BK-154: a contract sent or accepted before the booking changed no longer says what it says.
  // Without view_pricing the prices were stripped, so the server worked this out before it did.
  const contractStale = booking.pricing_hidden === true
    ? booking.contract_stale ?? null
    : contractOutOfDate(
        { ...booking, date_tbd: isDateTbd },
        items as unknown as ContractTermsItem[],
      );
  const paperwork = paperworkWarning(
    { ...booking, date_tbd: isDateTbd, contract_out_of_date: contractStale !== null },
    getTodayIsoDate(),
  );
  const internalNotesForDisplay = booking.internal_notes
    ? booking.internal_notes
        .split('\n')
        .filter((line) => line.trim() !== DATE_TBD_NOTE)
        .join('\n')
        .trim() || null
    : null
  const depositAmount = toNumber(booking.deposit_amount, 0);
  const depositRequired = depositAmount > 0;
  // Only while the flag is on (the page sets it). Paid or waived since the page loaded ends it.
  const depositAwaitingConfirmation =
    depositConfirmation?.awaiting === true && depositRequired && !booking.deposit_paid_date;
  const appliedDepositAmount = toNumber(booking.applied_deposit_amount, 0);
  const depositAppliedToInvoice = Boolean(booking.invoice_id && booking.invoice_deposit_treatment === "deducted");
  // BK-063: PayPal took the deposit after the booking was cancelled. It is recorded so it can go
  // back, and the page says so until it has.
  const depositPaidAfterCancellation = Boolean(
    booking.status === 'cancelled' &&
      booking.paypal_deposit_capture_id &&
      booking.deposit_paid_date &&
      booking.cancelled_at &&
      Date.parse(booking.deposit_paid_date) > Date.parse(booking.cancelled_at) &&
      refundTotals.totalRefunded + refundTotals.totalPending < depositAmount,
  );
  // BK-065: what a cancellation promised to refund, until the refunds recorded reach it.
  const refundOwed = booking.status === 'cancelled' ? refundStillOwed(booking, refundTotals.totalRefunded) : 0;
  // Money the booking holds that a refund can return: the deposit paid and the payments on the
  // booking. Before the event only the deposit is returned this way (the deposit refund rules).
  const refundableHeld = booking.status === 'cancelled'
    ? (booking.deposit_paid_date ? depositAmount : 0) +
      (booking.payments ?? []).reduce((sum, payment) => sum + toNumber(payment.amount), 0)
    : depositAmount;
  // Colours the deposit line the way the bookings list colours its deposit badge.
  const depositPaymentState: PrivateBookingPaymentState = !depositRequired
    ? 'not_required'
    : booking.deposit_paid_date
      ? 'deposit_paid'
      : depositAwaitingConfirmation
        ? 'deposit_to_be_confirmed'
        : 'deposit_due';

  // Stored prices are NET (SOP 2026-07); customer-payable figures are gross.
  // Computed locally from items so the summary stays live during edits.
  const bookingMoney = computeBookingMoney(
    items,
    booking.discount_type,
    booking.discount_amount,
  );

  const supplementaryTotal = toNumber(booking.supplementary_charges_total, 0);
  const aggregateBookingTotal = bookingMoney.grossTotal + supplementaryTotal;
  // BK-062, BK-131: a hire whose night has passed is closed out, its balance and deposit recorded.
  const closeOutPaidSoFar = (booking.payments ?? []).reduce((sum, payment) => sum + toNumber(payment.amount), 0) + appliedDepositAmount;
  const closeOutBalance = booking.invoice_id && booking.invoice_balance_total != null
    ? toNumber(booking.invoice_balance_total)
    : Math.max(0, aggregateBookingTotal - closeOutPaidSoFar);
  const closeOutDepositLeft = booking.deposit_paid_date && !depositAppliedToInvoice &&
    (!booking.deposit_refund_status || booking.deposit_refund_status === 'partially_refunded')
    ? Math.max(0, depositAmount - refundTotals.totalRefunded - refundTotals.totalPending)
    : 0;
  const showCloseOut = !isDateTbd && Boolean(booking.event_date) &&
    String(booking.event_date).slice(0, 10) <= getTodayIsoDate() &&
    (booking.status === 'confirmed' || (booking.status === 'completed' && closeOutDepositLeft > 0));

  const editDepositValue = Number(editDepositAmount);
  const showDepositReductionReason =
    editingDeposit && Number.isFinite(editDepositValue) && editDepositValue > 0 && editDepositValue < 250;
  const showDepositWaiver =
    editingDeposit && editDepositAmount.trim() !== '' && editDepositValue === 0;

  // The Next step bar runs the same handlers the controls further down use. A kind is left out
  // when that control is not on the page for this person, so the bar never offers a button that
  // opens something that is not there. The server checks every action again.
  const bringIntoView = (elementId: string): void => {
    const target = document.getElementById(elementId);
    if (!target) {
      toast.error('That part of the page is not available for this booking.');
      return;
    }
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    target.focus?.({ preventScroll: true });
  };
  const balanceStillOwed = !isDateTbd && closeOutBalance > 0;
  const nextStepControls: Partial<Record<NextStepActionKind, NextStepControl>> = {};
  // The money controls (refund, deposit, payments, close-out, adding a priced item) are not on the
  // page without pricing access, so the bar does not offer them either.
  if (canRefund && pricingVisible) nextStepControls.process_refund = { run: () => setShowRefundDialog(true) };
  if (canEdit) {
    if (pricingVisible) nextStepControls.add_room = { run: () => setShowAddItemModal(true) };
    nextStepControls.set_guest_count = { run: () => router.push(`/private-bookings/${bookingId}/edit`) };
    nextStepControls.send_contract = {
      run: () => void handleSendContract(),
      loading: sendingContract,
      disabledReason: booking.contact_email ? undefined : 'Add an email address to this booking to send the contract.',
    };
    nextStepControls.record_acceptance = { run: () => setShowAcceptanceModal(true) };
    nextStepControls.confirm_booking = { run: () => setShowStatusModal(true) };
  }
  if (pricingVisible && canManageDeposits && depositAwaitingConfirmation) {
    nextStepControls.confirm_deposit = { run: () => setConfirmDepositRequest((count) => count + 1) };
  }
  if (pricingVisible && canManageDeposits && depositRequired && !booking.deposit_paid_date) {
    nextStepControls.record_deposit_payment = { run: () => setShowDepositModal(true) };
  }
  if (pricingVisible && canManageDeposits && (balanceStillOwed || booking.invoice_id)) {
    nextStepControls.record_balance_payment = {
      run: () => (booking.invoice_id ? bringIntoView('booking-billing') : setShowFinalModal(true)),
    };
  }
  if (canOverrideCapacity === true && canManageDeposits) {
    nextStepControls.approve_risk = { run: () => bringIntoView('risk-decision-select') };
  }
  nextStepControls.try_again = { run: () => router.refresh() };
  if (pricingVisible && showCloseOut && (canManageDeposits || canEdit)) {
    nextStepControls.close_out = { run: () => bringIntoView('close-out-panel') };
  }

  return (
    <PageLayout
      {...layoutProps}
      headerActions={
        <>
          {/* With Change Status and Edit there are more than three actions, so Share Link and
              Open Contract collapse into the labelled More menu. The contract is a PDF that opens
              outside the app, so it is an action, not a tab. */}
          {canEdit ? (
            <Dropdown
              width="auto"
              trigger={
                <Button type="button" variant="secondary" size="sm" iconRight={<Icon name="chevronDown" size={14} />}>
                  More
                </Button>
              }
            >
              <DropdownItem
                icon={<Icon name="link" size={16} />}
                onClick={() => void handleCopyPortalLink()}
                disabled={isCopyingLink}
              >
                Share Link
              </DropdownItem>
              <DropdownItem
                icon={<Icon name="link" size={16} />}
                onClick={() => setShowRevokeLinksModal(true)}
              >
                Switch Off Old Links
              </DropdownItem>
              <DropdownItem
                icon={<Icon name="externalLink" size={16} />}
                onClick={() => window.open(privateBookingContractHref(bookingId), '_blank', 'noopener,noreferrer')}
              >
                Open Contract
              </DropdownItem>
            </Dropdown>
          ) : (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={handleCopyPortalLink}
                loading={isCopyingLink}
                icon={<Icon name="link" size={16} />}
                aria-label="Copy customer portal link to clipboard"
              >
                Share Link
              </Button>
              <LinkButton
                href={privateBookingContractHref(bookingId)}
                target="_blank"
                variant="secondary"
                size="sm"
                icon={<Icon name="externalLink" size={16} />}
              >
                Open Contract
              </LinkButton>
            </>
          )}
          {canEdit && (
            <>
              <Button variant="secondary" size="sm" onClick={() => setShowStatusModal(true)}>Change Status</Button>
              <LinkButton variant="secondary" size="sm" href={`/private-bookings/${bookingId}/edit`}>Edit</LinkButton>
            </>
          )}
        </>
      }
    >
      <NextStepBar nextStep={nextStep} controls={nextStepControls} canApproveRisk={canOverrideCapacity === true} />

      {/* The customer's profile, one tap from the booking (BK-181). */}
      <p className="text-sm text-text-muted">
        Customer:{' '}
        <CustomerLink
          customerId={booking.customer_id}
          name={booking.customer_full_name || booking.customer_name}
          fallback="Unknown customer"
        />
      </p>

      {pageError && (
        <Alert
          tone="danger"
          title="We couldn’t refresh the booking"
        >
          {pageError}
        </Alert>
      )}

      <RecordLockBanner booking={booking} />

      {pricingVisible && showCloseOut && (
        <CloseOutPanel
          bookingId={bookingId}
          balanceOutstanding={closeOutBalance}
          depositLeft={closeOutDepositLeft}
          invoiced={Boolean(booking.invoice_id)}
          canClose={canManageDeposits || canEdit}
          canRefund={canRefund}
          onOpenRefund={() => setShowRefundDialog(true)}
          onClosed={() => router.refresh()}
        />
      )}

      {pricingVisible && refundOwed > 0 && (
        <Alert tone="warning" title={`Refund owed: ${formatMoney(refundOwed)}`}>
          <p>
            Refunds on this booking should total {formatMoney(toNumber(booking.refund_due_amount))}
            {booking.refund_due_by ? ` by ${formatDateFull(booking.refund_due_by)}` : ''}, as the cancellation promised.
            {refundTotals.totalRefunded > 0 ? ` ${formatMoney(refundTotals.totalRefunded)} has been refunded so far.` : ''}
            {refundTotals.totalPending > 0 ? ` ${formatMoney(refundTotals.totalPending)} is waiting on PayPal.` : ''}
            {depositPaidAfterCancellation ? ' The deposit was paid through PayPal after the booking was cancelled.' : ''}
          </p>
          {canRefund && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2"
              onClick={() => setShowRefundDialog(true)}
            >
              Record the refund
            </Button>
          )}
        </Alert>
      )}

      {pricingVisible && refundOwed <= 0 && !booking.refund_due_amount && depositPaidAfterCancellation && (
        <Alert tone="danger" title="Deposit paid after this booking was cancelled">
          <p>
            The guest paid a {formatMoney(depositAmount)} deposit through PayPal after this booking
            was cancelled. Refund it, unless the guest is coming after all.
          </p>
          {canRefund && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2"
              onClick={() => setShowRefundDialog(true)}
            >
              Refund deposit
            </Button>
          )}
        </Alert>
      )}

      {pricingVisible && depositAwaitingConfirmation && (
        <ConfirmDepositPanel
          bookingId={bookingId}
          depositAmount={depositAmount}
          holdExpiryPreview={depositConfirmation?.holdExpiryPreview ?? null}
          isDateTbd={isDateTbd}
          canConfirm={canManageDeposits}
          openRequest={confirmDepositRequest}
          onConfirmed={() => router.refresh()}
        />
      )}

      <HireReadinessPanel
        bookingId={bookingId}
        view={hireReadiness ?? null}
        loadFailed={hireReadinessError === true}
        guestCount={booking.guest_count === null || booking.guest_count === undefined ? null : toNumber(booking.guest_count)}
        canOverrideCapacity={canOverrideCapacity === true}
        onChanged={() => router.refresh()}
      />

      <HireNightPanel view={hireNight ?? null} loadFailed={hireNightError === true} />

      <KitchenLoadEditor
        title="Kitchen"
        summary={kitchen ?? null}
        loadFailed={kitchenError === true}
        automaticRule="Left blank, a hire with kitchen catering booked counts each guest as one cover, at its start time, once it holds its room."
        emptyReason="No kitchen covers are counted: no kitchen catering is booked, or the hire does not hold its room yet."
        canEdit={permissions.canEdit}
        save={(input) => setPrivateBookingKitchenLoad(bookingId, { covers: input.covers, foodTime: input.foodTime })}
        onSaved={() => router.refresh()}
      />

      {isDateTbd && (
        <Alert
          tone="warning"
          title="Event date and time still to be confirmed"
        >
          Keep this booking in draft until the customer confirms the event details.
        </Alert>
      )}

      {paperwork && (
        <Alert tone="warning" title="Paperwork outstanding">
          <p>{paperwork.timing}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {paperwork.sentences.map((sentence) => (
              <li key={sentence}>{sentence}</li>
            ))}
          </ul>
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-6">
          <EventDetailsSection
            booking={booking}
            isDateTbd={isDateTbd}
            canEdit={canEdit}
            sendingCalendarInvite={sendingCalendarInvite}
            handleResendCalendarInvite={handleResendCalendarInvite}
          />

          <BookingItemsSection
            items={items}
            canEdit={canEdit}
            showPrices={pricingVisible}
            isReordering={isReordering}
            setShowAddItemModal={setShowAddItemModal}
            handleDragEnd={handleDragEnd}
            setEditingItem={setEditingItem}
            setShowEditItemModal={setShowEditItemModal}
            setDeleteConfirm={setDeleteConfirm}
          />

          <NotesSection booking={booking} internalNotesForDisplay={internalNotesForDisplay} />

          <WaiverRiskPanel
            booking={booking}
            canManage={canManageDeposits}
            onChanged={refreshWorkflow}
          />

          <SuppliersPanel
            bookingId={bookingId}
            canEdit={canEdit}
            canManage={canManageDeposits}
            refreshKey={workflowRefreshKey}
            onChanged={refreshWorkflow}
          />

          <DeductionsPanel
            bookingId={bookingId}
            canManage={canManageDeposits}
            refreshKey={workflowRefreshKey}
          />

          <ComplaintsPanel
            bookingId={bookingId}
            canManage={canManageDeposits}
            refreshKey={workflowRefreshKey}
          />
        </div>

        {/* Sidebar - Right 1/3 */}
        <div className="space-y-6">
          <QuickBookingUpdateSection bookingId={bookingId} canEdit={canEdit} refreshBooking={refreshBooking} />

          {/* Financial Summary Card */}
          {pricingVisible && (
          <Card>
            <CardHeader
              title="Financial Summary"
              action={
                canEdit ? (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={() => setShowDiscountModal(true)}
                  >
                    Apply Discount
                  </Button>
                ) : undefined
              }
            />
            <CardBody className="space-y-3">
              <div className="space-y-3">
                {/* Always show original price and discounts */}
                <div className="flex justify-between text-sm">
                  <span className="text-text-muted">
                    Original Price (before discounts)
                  </span>
                  <span className="font-medium text-text">
                    {items.length > 0
                      ? formatMoney(calculateOriginalTotal())
                      : formatMoney(0)}
                  </span>
                </div>

                {/* Show item-level discounts if any */}
                {calculateItemDiscounts() > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-success-fg">Item Discounts</span>
                    <span className="font-medium text-success-fg">
                      -{formatMoney(calculateItemDiscounts())}
                    </span>
                  </div>
                )}

                <div className="flex justify-between text-sm">
                  <span className="text-text-muted">Subtotal</span>
                  <span className="font-medium text-text">
                    {items.length > 0 ? formatMoney(calculateSubtotal()) : formatMoney(0)}
                  </span>
                </div>

                {/* Show booking-level discount if any */}
                {!!booking.discount_amount && booking.discount_amount > 0 && (
                  <>
                    <div className="flex justify-between text-sm">
                      <span className="text-success-fg">
                        Booking Discount (
                        {booking.discount_type === "percent"
                          ? `${booking.discount_amount}%`
                          : `£${booking.discount_amount}`}
                        )
                        {booking.discount_reason && (
                          <span className="block text-xs text-text-muted font-normal mt-1">
                            {booking.discount_reason}
                          </span>
                        )}
                      </span>
                      <span className="font-medium text-success-fg">
                        -{formatMoney(calculateSubtotal() - calculateTotal())}
                      </span>
                    </div>
                  </>
                )}

                {/* Show total savings if any discounts */}
                {(calculateItemDiscounts() > 0 ||
                  (booking.discount_amount && booking.discount_amount > 0)) && (
                  <div className="bg-success-soft border border-success-border p-2 rounded-default">
                    <div className="flex justify-between text-sm">
                      <span className="font-medium text-success-fg">
                        Total Savings
                      </span>
                      <span className="font-bold text-success-fg">
                        {formatMoney(calculateOriginalTotal() - calculateTotal())}
                      </span>
                    </div>
                  </div>
                )}

                <div className="pt-3 border-t border-border space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="text-text-muted">Event price (ex VAT)</span>
                    <span className="font-medium text-text">
                      {formatMoney(bookingMoney.discountedNet)}
                    </span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-text-muted">VAT</span>
                    <span className="font-medium text-text">
                      {formatMoney(bookingMoney.vatAmount)}
                    </span>
                  </div>
                  {supplementaryTotal > 0 && <div className="flex justify-between text-sm"><span>Additional invoices inc. VAT</span><span>{formatMoney(supplementaryTotal)}</span></div>}
                  {toNumber(booking.invoice_credits_total) > 0 && <div className="flex justify-between text-sm"><span>Credits issued (shown separately)</span><span>{formatMoney(booking.invoice_credits_total)}</span></div>}
                  <div className="flex justify-between">
                    <span className="text-base font-medium text-text">
                      Total charges inc. VAT
                    </span>
                    <span className="text-xl font-bold text-text">
                      {formatMoney(aggregateBookingTotal)}
                    </span>
                  </div>
                </div>
              </div>

              <div className="space-y-3 pt-3 border-t border-border">
                <div className="bg-info-soft border border-info-border p-3 rounded-default">
                  <p className="text-xs font-medium text-info-fg mb-2">
                    {depositAppliedToInvoice ? "Deposit applied to invoice" : "Refundable Deposit"}
                  </p>
                  <div className="flex justify-between items-start">
                    <div className="flex-1">
                      <p className="text-sm font-medium text-text">
                        {depositAppliedToInvoice ? "Applied towards event price" : "Security Deposit"}
                      </p>
                      <p className={`text-xs ${privateBookingPaymentTextClass(depositPaymentState)}`}>
                        {!depositRequired
                          ? "No deposit required"
                          : booking.deposit_paid_date
                          ? `Paid ${formatDateFull(booking.deposit_paid_date)}`
                          : depositAwaitingConfirmation
                          ? "To be confirmed: the guest has not been told yet"
                          : "Not paid"}
                      </p>
                    </div>
                  <div className="text-right">
                    {editingDeposit ? (
                      <div className="space-y-2">
                        <div className="flex items-center gap-1 justify-end">
                          <Input
                            type="number"
                            value={editDepositAmount}
                            onChange={(e) => setEditDepositAmount(e.target.value)}
                            disabled={savingDeposit}
                            min="0"
                            step="0.01"
                            placeholder="Amount"
                            aria-label="Deposit amount"
                            inputSize="sm"
                            className="w-24"
                          />
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={handleSaveDepositAmount}
                            loading={savingDeposit}
                            disabled={savingDeposit}
                            aria-label="Save deposit amount"
                          >
                            <Icon name="check" size={16} />
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setEditingDeposit(false)}
                            disabled={savingDeposit}
                            type="button"
                            aria-label="Cancel edit"
                          >
                            <Icon name="x" size={16} />
                          </Button>
                        </div>
                        {showDepositReductionReason && (
                          <div className="text-left">
                            <Textarea
                              label="Reason for reduced deposit (GM discretion)"
                              value={depositEditReason}
                              onChange={(e) => setDepositEditReason(e.target.value)}
                              rows={2}
                              required
                              disabled={savingDeposit}
                              placeholder="Standard deposit is £250"
                            />
                          </div>
                        )}
                        {showDepositWaiver && (
                          <div className="space-y-2 text-left">
                            <Checkbox
                              label="Deposit waived (GM approved: venue-hosted/internal event)"
                              checked={depositWaiveConfirmed}
                              onChange={(checked) => setDepositWaiveConfirmed(checked)}
                              disabled={savingDeposit}
                            />
                            <Textarea
                              value={depositEditReason}
                              onChange={(e) => setDepositEditReason(e.target.value)}
                              rows={2}
                              required
                              disabled={savingDeposit}
                              placeholder="Reason for waiving the deposit"
                              aria-label="Reason for waiving the deposit"
                            />
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-1 justify-end">
                        <p className="text-sm font-medium text-text">
                          {depositAppliedToInvoice ? formatMoney(appliedDepositAmount) : depositRequired ? formatMoney(depositAmount) : "No deposit"}
                        </p>
                        {!booking.deposit_paid_date && canManageDeposits && (
                          <IconButton
                            type="button"
                            size="sm"
                            onClick={() => {
                              setEditDepositAmount(String(depositAmount));
                              setDepositEditReason('');
                              setDepositWaiveConfirmed(false);
                              setEditingDeposit(true);
                            }}
                            className="text-text-muted"
                            label="Edit deposit amount"
                            icon={<Icon name="edit" size={14} />}
                          />
                        )}
                      </div>
                    )}
                    {!booking.deposit_paid_date &&
                      depositRequired &&
                      (booking.status === "draft" || booking.status === "confirmed") &&
                      canManageDeposits && (
                        <div className="mt-1 flex flex-col gap-1 items-end">
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            onClick={() => setShowDepositModal(true)}
                          >
                            Record Payment
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={handlePaypalDeposit}
                            disabled={paypalDepositLoading}
                            loading={paypalDepositLoading}
                          >
                            Pay via PayPal
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={handleCopyPortalLink}
                            disabled={isCopyingLink}
                            loading={isCopyingLink}
                          >
                            Copy Payment Link
                          </Button>
                          {/* While the deposit is to be confirmed, Confirm deposit sends the link. */}
                          {!depositAwaitingConfirmation && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={handleSendDepositLink}
                              disabled={sendingDepositLink}
                              loading={sendingDepositLink}
                            >
                              Send Payment Link
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  {depositRequired && (
                    <p className="text-xs text-text-muted mt-2">
                      {depositAppliedToInvoice ? "This deposit has been applied to the invoice. Any refund needs an invoice review." : "Returned after event (subject to terms)"}
                    </p>
                  )}
                  {/* Refund status badge */}
                  {depositRequired && refundTotals.totalRefunded > 0 && (
                    <div className="mt-2">
                      <Badge
                        tone={privateBookingPaymentTone(
                          refundTotals.totalRefunded >= depositAmount ? 'refunded' : 'partially_refunded',
                        )}
                        size="sm"
                      >
                        {refundTotals.totalRefunded >= depositAmount ? 'Refunded' : 'Partially Refunded'}
                      </Badge>
                    </div>
                  )}
                  {/* Refund button */}
                  {depositRequired && !depositAppliedToInvoice && canRefund && booking.deposit_paid_date && refundTotals.totalRefunded < depositAmount && (
                    <div className="mt-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setShowRefundDialog(true)}
                      >
                        Process Refund
                      </Button>
                    </div>
                  )}
                </div>

                {/* Only a separately held deposit is additional to the event price. */}
                <div className="flex justify-between text-sm pt-3 border-t border-border">
                  <span className="font-medium text-text">
                    Total to pay before event
                  </span>
                  <span className="font-semibold text-text">
                    {formatMoney(
                      aggregateBookingTotal + (depositRequired && !depositAppliedToInvoice ? depositAmount : 0),
                    )}
                  </span>
                </div>

                {(() => {
                  const payments: PrivateBookingPayment[] = booking.payments ?? [];
                  const totalPaid = payments.reduce((sum, p) => sum + (p.amount ?? 0), 0) + appliedDepositAmount;
                  // Balance is VAT-inclusive: stored prices are net
                  const bookingTotal = aggregateBookingTotal;
                  // An applied invoice deposit is already included in totalPaid.
                  const remaining = booking.invoice_id && booking.invoice_balance_total != null
                    ? toNumber(booking.invoice_balance_total)
                    : Math.max(0, bookingTotal - totalPaid);
                  return (
                    <>
                      <div className="flex justify-between items-start">
                        <div className="flex-1">
                          <p className="text-sm font-medium text-text">
                            Balance Due
                          </p>
                          <p className="text-xs text-text-muted">
                            For original charges and issued extras
                          </p>
                          {booking.balance_due_date && (
                            <p className="text-xs text-text-muted">
                              Due by {formatDateFull(booking.balance_due_date)}
                            </p>
                          )}
                        </div>
                        <div className="text-right">
                          {isDateTbd ? (
                            <p className="text-sm font-medium text-text">To be confirmed</p>
                          ) : (
                            <>
                              {totalPaid > 0 && remaining > 0 && (
                                <p className="text-xs text-text-muted mb-0.5">
                                  {formatMoney(totalPaid)} of {formatMoney(bookingTotal)} paid
                                </p>
                              )}
                              <p className="text-sm font-medium text-text">
                                {formatMoney(remaining)}
                              </p>
                            </>
                          )}
                          {!isDateTbd && remaining > 0 && canManageDeposits && !booking.invoice_id && (
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              onClick={() => setShowFinalModal(true)}
                              className="mt-1"
                            >
                              Record Payment
                            </Button>
                          )}
                        </div>
                      </div>

                      {booking.invoice_id && remaining > 0 && <a href="#booking-billing" className="mt-2 block text-sm text-primary underline">Record payment against an invoice</a>}

                      <div className="mt-3 pt-3 border-t border-border">
                        <PaymentHistoryTable
                          payments={paymentHistory}
                          refunds={depositRefunds}
                          bookingId={bookingId}
                          canEditPayments={canEditPayments}
                          totalAmount={aggregateBookingTotal}
                        />
                      </div>

                      {booking.final_payment_date && remaining === 0 && (
                        <div className="pt-3 border-t border-border">
                          <div className="flex items-center justify-between">
                            <span className={`text-sm font-medium ${privateBookingPaymentTextClass('paid_in_full')}`}>
                              ✓ Fully Paid
                            </span>
                            <span className="text-xs text-text-muted">
                              {formatDateFull(booking.final_payment_date)}
                            </span>
                          </div>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </CardBody>
          </Card>
          )}

          {/* Refund history draws its own card, and nothing when there are no refunds. It fetches
              its own rows once, so the key remounts it when a refund is added or settles. */}
          {pricingVisible && booking.deposit_paid_date && (
            <RefundHistoryTable
              key={depositRefunds.map((refund) => `${refund.id}:${refund.status}`).join('|')}
              sourceType="private_booking"
              sourceId={booking.id}
            />
          )}

          {/* Signatures: where the contract and waiver have got to. Sent with Email Contract below. */}
          <BookingSigningPanel
            bookingId={bookingId}
            refreshKey={`${booking.contract_sent_at ?? ''}|${contractStale ? contractStale.changes.join(',') : 'current'}`}
          />
          <BookingSuppliersPanel bookingId={bookingId} />

          {/* Quick Actions Card. Sending a message is the Messages tab, so it has no button here. */}
          <Card>
            <CardHeader title="Quick Actions" />
            <CardBody>
              <div className="space-y-3">
                <Button
                  type="button"
                  variant="secondary"
                  className="w-full"
                  onClick={handleDownloadContract}
                  loading={downloadingContract}
                  icon={<Icon name="file" size={16} />}
                  iconRight={<Icon name="download" size={16} />}
                >
                  <span className="flex-1 text-left">Download Contract</span>
                </Button>

                <LinkButton
                  href={`/api/private-bookings/event-sheet?bookingId=${bookingId}`}
                  target="_blank"
                  variant="secondary"
                  className="w-full"
                  icon={<Icon name="clipboardList" size={16} />}
                  iconRight={<Icon name="externalLink" size={16} />}
                >
                  <span className="flex-1 text-left">Staff Event Sheet</span>
                </LinkButton>

                <Button
                  type="button"
                  variant="secondary"
                  className="w-full"
                  onClick={handleSendContract}
                  disabled={!booking.contact_email}
                  aria-describedby={!booking.contact_email ? 'contract-email-hint' : undefined}
                  loading={sendingContract}
                  icon={<Icon name="mail" size={16} />}
                  iconRight={<Icon name="chevronRight" size={16} />}
                >
                  <span className="flex-1 text-left">Email Contract</span>
                </Button>
                {!booking.contact_email && (
                  <p id="contract-email-hint" className="text-xs text-text-muted px-1">
                    Add an email address to this booking to send the contract.
                  </p>
                )}
                {booking.contract_sent_at ? (
                  <p className="text-xs text-text-muted px-1">
                    Contract sent {formatDateFull(booking.contract_sent_at)}
                    {booking.contract_sent_to ? ` to ${booking.contract_sent_to}` : ''}
                  </p>
                ) : (
                  <p className="text-xs text-warning-fg px-1">
                    Contract not yet sent: terms must reach the customer before the deposit is paid.
                  </p>
                )}

                {canInvoice && (() => {
                  const alreadyInvoiced = Boolean(booking.invoice_id);
                  const hasEmail = Boolean(booking.contact_email);
                  const isConfirmed = booking.status === 'confirmed';
                  const hasValue = (booking.items ?? []).some(
                    (bookingItem) => toNumber(bookingItem.line_total, 0) > 0,
                  );

                  // The reason a button cannot be used is shown as persistent
                  // text, never a tooltip: this screen is used on an iPad, and
                  // a tooltip on a disabled button reaches neither touch nor
                  // keyboard users.
                  const blockedReason = !isConfirmed
                    ? 'Only confirmed bookings can be invoiced.'
                    : !hasValue
                      ? 'Add priced items before invoicing this booking.'
                      : !hasEmail
                        ? 'Add an email address to invoice this booking.'
                        : null;

                  if (alreadyInvoiced) {
                    return (
                      <div className="rounded-default bg-surface-2 px-3 py-2">
                        <p className="text-sm font-medium text-text">
                          {booking.invoice_sent_at
                            ? `Invoice sent ${formatDateFull(booking.invoice_sent_at)}`
                            : 'Invoice created but not yet sent'}
                        </p>
                        <p className="mt-1 text-xs text-text-muted">
                          {booking.invoice_deposit_treatment === 'deducted'
                            ? 'Deposit applied to the invoice.'
                            : 'Deposit held separately.'}
                        </p>
                        {/* BK-154: the invoice reference names the event date and the due date
                            follows it, so a moved date leaves both behind. */}
                        {contractStale?.changes.includes('date') && (
                          <p className="mt-1 text-xs text-warning-fg">
                            The date has changed since the contract was sent. The invoice still
                            shows the old date in its reference and due date: cancel it and invoice
                            again to reissue it.
                          </p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-3">
                          <Link
                            href={`/invoices/${booking.invoice_id}`}
                            className="rounded-sm text-sm font-medium text-primary hover:underline focus-visible:outline-hidden focus-visible:shadow-ring"
                          >
                            View Invoice
                          </Link>
                          {!booking.invoice_sent_at && (
                            <Button
                              type="button"
                              variant="link"
                              size="sm"
                              onClick={handleRetryInvoiceEmail}
                              loading={retryingInvoiceEmail}
                            >
                              Email Invoice
                            </Button>
                          )}
                          {/* The way back when the booked items change after
                              invoicing. Cancelling voids the invoice and
                              releases the booking, so the generate button
                              returns and can raise a corrected invoice. */}
                          <Button
                            type="button"
                            variant="link"
                            size="sm"
                            className="text-danger-fg"
                            onClick={() => setShowCancelInvoiceModal(true)}
                          >
                            Cancel Invoice
                          </Button>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div>
                      <Button
                        type="button"
                        variant="secondary"
                        className="w-full"
                        onClick={handleOpenInvoiceModal}
                        disabled={Boolean(blockedReason)}
                        icon={<Icon name="file" size={16} />}
                        iconRight={<Icon name="chevronRight" size={16} />}
                      >
                        <span className="flex-1 text-left">Generate and Send Invoice</span>
                      </Button>
                      {blockedReason && (
                        <p className="mt-1 px-1 text-xs text-warning-fg">{blockedReason}</p>
                      )}
                    </div>
                  );
                })()}

              </div>
            </CardBody>
          </Card>

          <BookingInfoSection booking={booking} />

          <RecordLockControl
            booking={booking}
            canManage={canManageDeposits}
            onChanged={refreshWorkflow}
          />
        </div>
      </div>

      {booking.invoice_id && pricingVisible && (
        <>
          <PrivateBookingBilling bookingId={bookingId} canIssue={canInvoice} canRecordPayments={canManageDeposits} canAddExtras={['confirmed', 'completed'].includes(booking.status)} onChanged={refreshBooking} />
          <PrivateBookingReceiptPanel bookingId={bookingId} canGenerate={canInvoice} />
        </>
      )}

      <AuditTrailSection
        bookingId={bookingId}
        auditTrail={booking.audit_trail ?? []}
        hasMore={booking.audit_trail_has_more === true}
      />

      {/* Delete Confirmation */}
      <ConfirmDialog
        open={!!deleteConfirm}
        onClose={() => setDeleteConfirm(null)}
        onConfirm={() => deleteConfirm && handleDeleteItem(deleteConfirm)}
        title="Delete Item"
        message="This removes the item and its price from the booking. This cannot be undone."
        confirmLabel="Delete"
        tone="danger"
      />

      {/* Modals */}
      {pricingVisible && canManageDeposits && depositRequired && (
        <PaymentModal
          open={showDepositModal}
          onClose={() => setShowDepositModal(false)}
          bookingId={bookingId}
          type="deposit"
          amount={depositAmount}
          onSuccess={refreshBooking}
        />
      )}

      {pricingVisible && canManageDeposits && (() => {
        const payments: PrivateBookingPayment[] = booking?.payments ?? [];
        const totalPaid = payments.reduce((sum, p) => sum + (p.amount ?? 0), 0) + appliedDepositAmount;
        // An applied invoice deposit is already included in totalPaid. (gross, inc. VAT)
        const remaining = Math.max(0, aggregateBookingTotal - totalPaid);
        return (
          <PaymentModal
            open={showFinalModal}
            onClose={() => setShowFinalModal(false)}
            bookingId={bookingId}
            type="final"
            amount={remaining}
            maxAmount={remaining}
            onSuccess={refreshBooking}
          />
        );
      })()}

      {canEdit && acceptanceOpenedOnce && (
        <RecordContractAcceptanceModal
          bookingId={bookingId}
          open={showAcceptanceModal}
          onClose={() => setShowAcceptanceModal(false)}
          onRecorded={() => router.refresh()}
        />
      )}

      {canEdit && statusModalOpened && (
        <StatusModal
          open={showStatusModal}
          onClose={() => setShowStatusModal(false)}
          bookingId={bookingId}
          currentStatus={booking.status}
          onSuccess={refreshBooking}
        />
      )}

      {canEdit && pricingVisible && addItemModalOpened && (
        <AddItemModal
          open={showAddItemModal}
          onClose={() => setShowAddItemModal(false)}
          bookingId={bookingId}
          onItemAdded={refreshBooking}
        />
      )}

      {canEdit && pricingVisible && discountModalOpened && (
        <DiscountModal
          open={showDiscountModal}
          onClose={() => setShowDiscountModal(false)}
          bookingId={bookingId}
          currentTotal={calculateSubtotal()}
          onSuccess={refreshBooking}
        />
      )}

      {canEdit && pricingVisible && editingItem && (
        <EditItemModal
          open={showEditItemModal}
          onClose={() => {
            setShowEditItemModal(false);
            setEditingItem(null);
          }}
          item={editingItem}
          onSuccess={refreshBooking}
        />
      )}

      {invoiceModalOpened && (
      <InvoiceBookingModal
        open={invoiceModalOpen}
        onClose={() => setInvoiceModalOpen(false)}
        preview={invoicePreview}
        loading={invoicePreviewLoading}
        sending={invoiceSending}
        error={invoiceError}
        blocked={invoiceBlocked}
        onConfirm={handleConfirmInvoice}
      />
      )}

      <Modal
        open={showCancelInvoiceModal}
        onClose={() => {
          if (!cancellingInvoice) {
            setShowCancelInvoiceModal(false);
            setCancelInvoiceReason('');
          }
        }}
        title="Cancel Invoice"
        mobileFullscreen
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setShowCancelInvoiceModal(false);
                setCancelInvoiceReason('');
              }}
              disabled={cancellingInvoice}
            >
              Keep Invoice
            </Button>
            <Button
              variant="danger"
              onClick={handleCancelInvoice}
              disabled={cancellingInvoice || !cancelInvoiceReason.trim()}
              loading={cancellingInvoice}
            >
              Cancel Invoice
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-text">
            The invoice is voided and unlinked from this booking. The customer
            is not emailed, so tell them yourself that the old invoice no longer
            stands.
          </p>
          <p className="text-sm text-text">
            The deposit stays on the booking and is applied again to the
            replacement invoice. Change the items first, then use{' '}
            <span className="font-medium">Generate and Send Invoice</span>.
          </p>
          <Textarea
            label="Reason"
            value={cancelInvoiceReason}
            onChange={(e) => setCancelInvoiceReason(e.target.value)}
            placeholder="Booked items changed"
            rows={3}
            disabled={cancellingInvoice}
          />
        </div>
      </Modal>

      <Modal
        open={showRevokeLinksModal}
        onClose={() => {
          if (!revokingLinks) setShowRevokeLinksModal(false);
        }}
        title="Switch Off Old Links"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowRevokeLinksModal(false)} disabled={revokingLinks}>
              Keep Them
            </Button>
            <Button variant="danger" onClick={handleRevokePortalLinks} loading={revokingLinks}>
              Switch Off and Copy New Link
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-text">
            Every booking page link sent for this booking stops working, in every email and text
            already sent. Use this when a link has been forwarded to someone who should not see
            the booking.
          </p>
          <p className="text-sm text-text">
            A new link is copied for you to send to the guest. Nothing is sent automatically.
          </p>
        </div>
      </Modal>

      {canRefund && pricingVisible && booking && refundDialogOpened && (
        <RefundDialog
          open={showRefundDialog}
          onOpenChange={setShowRefundDialog}
          sourceType="private_booking"
          sourceId={booking.id}
          originalAmount={refundableHeld}
          totalRefunded={refundTotals.totalRefunded}
          totalPending={refundTotals.totalPending}
          hasPayPalCapture={!!booking.paypal_deposit_capture_id}
          captureExpired={
            booking.deposit_paid_date
              ? (new Date().getTime() - new Date(booking.deposit_paid_date).getTime()) / (1000 * 60 * 60 * 24) > 180
              : false
          }
        />
      )}
    </PageLayout>
  );
}
