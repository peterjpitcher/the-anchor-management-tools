'use client'

import React, { useCallback, useRef, type FormEvent } from 'react'
import type { FohCustomerSearchResult } from '../types'
import type { UseFohCreateBookingReturn } from '../hooks/useFohCreateBooking'
import { FohCreateBookingModal, type CreateForm } from './FohCreateBookingModal'

/**
 * The create-booking dialog wired to `useFohCreateBooking`, shared by Front of House and Back of
 * House so the two screens cannot drift apart in what they pass it. The customer handlers are
 * stable, so the memoised dialog does not redraw on every render of the screen behind it.
 */
export function FohCreateBookingDialog({
  createBooking,
  canEdit,
  canWaiveDeposit,
  serviceDateNow,
  errorMessage,
  onSetErrorMessage,
}: {
  createBooking: UseFohCreateBookingReturn
  canEdit: boolean
  canWaiveDeposit: boolean
  /** The service date in force (FOH); the dialog falls back to the calendar date. */
  serviceDateNow?: string
  errorMessage: string | null
  onSetErrorMessage: (message: string | null) => void
}) {
  // The hook's functions are new on every render, so each handler reads the latest one through a
  // ref and stays the same function itself.
  const latest = useRef(createBooking)
  latest.current = createBooking
  const latestErrorSetter = useRef(onSetErrorMessage)
  latestErrorSetter.current = onSetErrorMessage

  const onSelectCustomer = useCallback((customer: FohCustomerSearchResult) => {
    latest.current.setSelectedCustomer(customer)
    latest.current.setCreateForm((current) => ({ ...current, phone: customer.mobile_e164 || customer.mobile_number || '' }))
  }, [])
  const onClearCustomer = useCallback(() => {
    latest.current.setSelectedCustomer(null)
    latest.current.setCustomerQuery('')
    latest.current.setCustomerResults([])
  }, [])
  const onClose = useCallback(() => latest.current.closeCreateModal(), [])
  const onSubmit = useCallback((event: FormEvent<HTMLFormElement>) => latest.current.handleCreateBooking(event), [])
  const onSetCreateForm = useCallback(
    (updater: (current: CreateForm) => CreateForm) => latest.current.setCreateForm(updater),
    []
  )
  const onSetCustomerQuery = useCallback((query: string) => latest.current.setCustomerQuery(query), [])
  const onSetSeasonalAnswer = useCallback((accepted: boolean) => latest.current.setSeasonalAnswer(accepted), [])
  const onSetTableEventPromptAcknowledgedEventId = useCallback(
    (id: string | null) => latest.current.setTableEventPromptAcknowledgedEventId(id),
    []
  )
  const onSetWalkInPurposeAutoSelectionEnabled = useCallback(
    (enabled: boolean) => latest.current.setWalkInPurposeAutoSelectionEnabled(enabled),
    []
  )
  const onSetError = useCallback((message: string | null) => latestErrorSetter.current(message), [])

  return (
    <FohCreateBookingModal
      open={createBooking.isCreateModalOpen}
      serviceDateNow={serviceDateNow}
      createMode={createBooking.createMode}
      createForm={createBooking.createForm}
      canWaiveDeposit={canWaiveDeposit}
      canEdit={canEdit}
      walkInTargetTable={createBooking.walkInTargetTable}
      submittingBooking={createBooking.submittingBooking}
      customerQuery={createBooking.customerQuery}
      completedCustomerSearchQuery={createBooking.completedCustomerSearchQuery}
      customerResults={createBooking.customerResults}
      selectedCustomer={createBooking.selectedCustomer}
      searchingCustomers={createBooking.searchingCustomers}
      eventOptions={createBooking.eventOptions}
      loadingEventOptions={createBooking.loadingEventOptions}
      eventOptionsError={createBooking.eventOptionsError}
      selectedEventOption={createBooking.selectedEventOption}
      overlappingEventForTable={createBooking.overlappingEventForTable}
      tableEventPromptAcknowledgedEventId={createBooking.tableEventPromptAcknowledgedEventId}
      walkInPurposeAutoSelectionEnabled={createBooking.walkInPurposeAutoSelectionEnabled}
      formRequiresDeposit={createBooking.formRequiresDeposit}
      seasonalPeriod={createBooking.seasonalPeriod}
      christmasPreorderCutoffDays={createBooking.christmasPreorderCutoffDays}
      seasonalAnswer={createBooking.seasonalAnswer}
      onSetSeasonalAnswer={onSetSeasonalAnswer}
      errorMessage={errorMessage}
      onClose={onClose}
      onSubmit={onSubmit}
      onSetCreateForm={onSetCreateForm}
      onSetCustomerQuery={onSetCustomerQuery}
      onSelectCustomer={onSelectCustomer}
      onClearCustomer={onClearCustomer}
      onSetTableEventPromptAcknowledgedEventId={onSetTableEventPromptAcknowledgedEventId}
      onSetWalkInPurposeAutoSelectionEnabled={onSetWalkInPurposeAutoSelectionEnabled}
      onSetErrorMessage={onSetError}
    />
  )
}
