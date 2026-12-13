'use client'

import { useState, useEffect } from 'react'
import { Button, Card, Checkbox, ConfirmDialog, Icon, Input, Modal, SubHeading, toast } from '@/ds'
import { createSpecialHours, updateSpecialHours, deleteSpecialHours, getBusinessHoursByDay } from '@/app/actions/business-hours'
import { hoursImpactNoticeFrom, type HoursImpactNotice } from './HoursImpactDialog'
import { SpecialHours, ScheduleConfigItem } from '@/types/business-hours'
import { formatDateInLondon, toLocalIsoDate } from '@/lib/dateUtils'
import {
  applyServiceWindows,
  readServiceWindows,
  validateServiceWindows,
} from '@/lib/business-hours/service-windows'
import { ServiceWindowList, withAddedService } from './FoodServiceEditor'

/** Minutes since midnight from "HH:MM" or "HH:MM:SS". Null when unparseable. */
function toMinutes(value: string | null | undefined): number | null {
  if (!value) return null
  const [hh, mm] = value.split(':')
  const hours = Number(hh)
  const minutes = Number(mm)
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null
  return hours * 60 + minutes
}

/**
 * Drops service slots that cannot sit inside the given hours.
 *
 * This mirrors public.validate_schedule_config in the database, deliberately and
 * exactly, including the past-midnight handling: a window whose close is at or
 * before its open runs into the next day, and on such a day an early-clock slot
 * belongs to the far end of the session rather than before opening. Keeping the
 * two in step is what stops the database rejecting a save the form allowed.
 *
 * Food slots ('food' and 'sunday_lunch') must also sit inside the kitchen
 * window. 'regular' is excluded from that on purpose: it gates drinks as well as
 * food, so it may legitimately run past the kitchen close.
 */
export function reconcileScheduleConfig(
  slots: ScheduleConfigItem[],
  hours: {
    isClosed: boolean
    opens: string
    closes: string
    isKitchenClosed: boolean
    kitchenOpens: string
    kitchenCloses: string
  }
): { kept: ScheduleConfigItem[]; dropped: string[] } {
  if (!slots || slots.length === 0) return { kept: [], dropped: [] }

  // A closed day cannot carry any services at all.
  if (hours.isClosed) {
    return { kept: [], dropped: slots.map((s) => s.name || 'service') }
  }

  const openMin = toMinutes(hours.opens)
  let closeMin = toMinutes(hours.closes)
  if (openMin === null || closeMin === null) {
    // Without both ends of the window the database will reject any slot anyway.
    return { kept: [], dropped: slots.map((s) => s.name || 'service') }
  }
  if (closeMin <= openMin) closeMin += 1440

  const kitchenOpenMin = hours.isKitchenClosed ? null : toMinutes(hours.kitchenOpens)
  let kitchenCloseMin = hours.isKitchenClosed ? null : toMinutes(hours.kitchenCloses)
  if (kitchenOpenMin !== null && kitchenCloseMin !== null && kitchenCloseMin <= kitchenOpenMin) {
    kitchenCloseMin += 1440
  }

  const kept: ScheduleConfigItem[] = []
  const dropped: string[] = []

  for (const slot of slots) {
    const label = slot.name || 'service'
    let startMin = toMinutes(slot.starts_at)
    let endMin = toMinutes(slot.ends_at)

    if (startMin === null || endMin === null) {
      dropped.push(label)
      continue
    }
    if (endMin <= startMin) endMin += 1440
    if (startMin < openMin && closeMin > 1440) {
      startMin += 1440
      endMin += 1440
    }

    if (startMin < openMin || endMin > closeMin) {
      dropped.push(label)
      continue
    }

    const type = (slot.booking_type || 'regular').trim().toLowerCase()
    if (type === 'food' || type === 'sunday_lunch') {
      if (kitchenOpenMin === null || kitchenCloseMin === null) {
        dropped.push(label)
        continue
      }
      if (startMin < kitchenOpenMin || endMin > kitchenCloseMin) {
        dropped.push(label)
        continue
      }
    }

    kept.push(slot)
  }

  return { kept, dropped }
}

interface SpecialHoursModalProps {
  isOpen: boolean
  onClose: () => void
  date: Date
  initialData?: SpecialHours | null
  canManage: boolean
  /** Called after a save, with what it says about bookings left outside the hours (BK-076). */
  onSave: (notice?: HoursImpactNotice | null) => void
}

export function SpecialHoursModal({ 
  isOpen, 
  onClose, 
  date, 
  initialData, 
  canManage,
  onSave 
}: SpecialHoursModalProps) {
  const [loading, setLoading] = useState(false)
  const [fetchingDefaults, setFetchingDefaults] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  
  // Form State
  const [isClosed, setIsClosed] = useState(false)
  const [isKitchenClosed, setIsKitchenClosed] = useState(false)
  const [isLunchClosed, setIsLunchClosed] = useState(false)
  const [opens, setOpens] = useState('')
  const [closes, setCloses] = useState('')
  const [kitchenOpens, setKitchenOpens] = useState('')
  const [kitchenCloses, setKitchenCloses] = useState('')
  const [sundayLunchOpens, setSundayLunchOpens] = useState('')
  const [sundayLunchCloses, setSundayLunchCloses] = useState('')
  const [note, setNote] = useState('')
  const [scheduleConfig, setScheduleConfig] = useState<ScheduleConfigItem[]>([])
  // Only rows someone has changed are checked. A stored regular slot may run past
  // the kitchen close (it gates drinks too, see reconcileScheduleConfig), and that
  // must not block a save that only changes the note.
  const [servicesEdited, setServicesEdited] = useState(false)

  // Initialize state when modal opens or date changes
  useEffect(() => {
    setServicesEdited(false)
    if (initialData) {
      setIsClosed(initialData.is_closed)
      setIsKitchenClosed(initialData.is_kitchen_closed || false)
      setOpens(initialData.opens || '')
      setCloses(initialData.closes || '')
      setKitchenOpens(initialData.kitchen_opens || '')
      setKitchenCloses(initialData.kitchen_closes || '')
      setNote(initialData.note || '')
      // Retained: carries existing seeded schedule_config through save without overwriting
      setScheduleConfig(initialData.schedule_config || [])

      // Extract Sunday Lunch from config
      const lunch = initialData.schedule_config?.find(c => c.booking_type === 'sunday_lunch')
      if (lunch) {
        setSundayLunchOpens(lunch.starts_at)
        setSundayLunchCloses(lunch.ends_at)
        setIsLunchClosed(false)
      } else {
        setSundayLunchOpens('')
        setSundayLunchCloses('')
        setIsLunchClosed(true) // If it's Sunday and no config, assume closed? Or just empty.
      }
      
    } else {
      // Reset to defaults or fetch regular hours
      setIsClosed(false)
      setIsKitchenClosed(false)
      setIsLunchClosed(false)
      setOpens('')
      setCloses('')
      setKitchenOpens('')
      setKitchenCloses('')
      setSundayLunchOpens('')
      setSundayLunchCloses('')
      setNote('')
      // Retained: reset schedule_config for new exceptions (preserves seeded data on save)
      setScheduleConfig([])

      // Auto-fetch default hours for this day to pre-fill
      if (isOpen) {
        fetchDefaults(date)
      }
    }
  }, [initialData, date, isOpen])

  const fetchDefaults = async (dateObj: Date) => {
    setFetchingDefaults(true)
    try {
      const dayOfWeek = dateObj.getDay()
      const result = await getBusinessHoursByDay(dayOfWeek)
    
      if (result.data) {
        const regular = result.data
        // Only pre-fill if we are not explicitly closed
        if (!regular.is_closed) {
          setOpens(regular.opens || '')
          setCloses(regular.closes || '')
          setKitchenOpens(regular.kitchen_opens || '')
          setKitchenCloses(regular.kitchen_closes || '')
          // Retained: pre-fills with regular day's schedule_config so save doesn't overwrite seeded data
          setScheduleConfig(regular.schedule_config || [])
          setIsKitchenClosed(regular.is_kitchen_closed || false)
        
          const lunch = regular.schedule_config?.find(c => c.booking_type === 'sunday_lunch')
          if (lunch) {
              setSundayLunchOpens(lunch.starts_at)
              setSundayLunchCloses(lunch.ends_at)
              setIsLunchClosed(false)
          } else {
              setIsLunchClosed(true)
          }
        }
      }
    } catch {
      // Pre-filling from the regular hours is a convenience; the times can still be typed in.
    } finally {
      setFetchingDefaults(false)
    }
  }

  const handleLunchTimeChange = (field: 'start' | 'end', value: string) => {
    if (field === 'start') setSundayLunchOpens(value)
    if (field === 'end') setSundayLunchCloses(value)
    
    // Update scheduleConfig in real-time for correct JSON submission
    // Note: Ideally we do this on submit, but if we want the "Slots" UI to be in sync, we should do it here.
    // However, for simplicity in this modal, we merge it on submit.
  }

  const handleDeleteConfirmed = async () => {
    if (!initialData?.id) return

    setLoading(true)
    const result = await deleteSpecialHours(initialData.id)
    setLoading(false)
    setShowDeleteConfirm(false)

    if (result.error) {
      toast.error(result.error)
    } else {
      toast.success('Exception removed')
      onSave(hoursImpactNoticeFrom(result))
      onClose()
    }
  }

  // The ordinary food services (lunch, dinner) for this date. Sunday lunch keeps
  // its own control below and is left untouched by these rows.
  const services = readServiceWindows(scheduleConfig)
  const showServices = !isClosed && !isKitchenClosed

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    // Services only govern food while the kitchen is open; on a kitchen-closed
    // date they are carried through as before and not checked here.
    if (showServices && servicesEdited && validateServiceWindows(services, kitchenOpens, kitchenCloses).length > 0) {
      toast.error('Fix the food service times before saving.')
      return
    }

    setLoading(true)

    const formData = new FormData()
    const dateStr = toLocalIsoDate(date)
    
    // Merge Sunday Lunch into scheduleConfig
    const finalConfig = [...scheduleConfig]
    const dayOfWeek = date.getDay()
    
    if (dayOfWeek === 0) { // Only process for Sunday
        const lunchIndex = finalConfig.findIndex(c => c.booking_type === 'sunday_lunch')
        
        if (isLunchClosed) {
            // Remove if exists
            if (lunchIndex !== -1) {
                finalConfig.splice(lunchIndex, 1)
            }
        } else {
            // Update or Create
            if (lunchIndex !== -1) {
                finalConfig[lunchIndex] = {
                    ...finalConfig[lunchIndex],
                    starts_at: sundayLunchOpens,
                    ends_at: sundayLunchCloses
                }
            } else {
                // Only add if we actually have times
                if (sundayLunchOpens && sundayLunchCloses) {
                    finalConfig.push({
                        name: 'Sunday Lunch',
                        starts_at: sundayLunchOpens,
                        ends_at: sundayLunchCloses,
                        capacity: 50, // Default capacity
                        booking_type: 'sunday_lunch'
                    })
                }
            }
        }
    }
    
    formData.append('date', dateStr)
    // For single day edit, end_date is same as date
    formData.append('end_date', dateStr)
    
    formData.append('is_closed', String(isClosed))
    formData.append('is_kitchen_closed', String(isKitchenClosed))
    formData.append('opens', opens)
    formData.append('closes', closes)
    formData.append('kitchen_opens', kitchenOpens)
    formData.append('kitchen_closes', kitchenCloses)
    formData.append('note', note)

    // Service slots are pre-filled from the regular weekday so an exception that
    // only changes the note keeps its seeded config. But an exception usually
    // changes the hours, and an inherited slot then falls outside them: opening
    // 12:00-15:00 on Christmas Day, a Friday, inherited Friday's 17:00-21:00
    // dinner and the database rejected the whole save. Reconcile the slots
    // against the hours actually entered, using the same rules the database
    // enforces, and say which ones were dropped.
    const { kept, dropped } = reconcileScheduleConfig(finalConfig, {
      isClosed,
      opens,
      closes,
      isKitchenClosed,
      kitchenOpens,
      kitchenCloses,
    })

    if (dropped.length > 0) {
      toast.info(
        `${dropped.length === 1 ? 'One service was' : `${dropped.length} services were`} removed because they fall outside these hours: ${dropped.join(', ')}.`,
        { duration: 8000 }
      )
    }

    formData.append('schedule_config', JSON.stringify(kept))

    let result
    if (initialData?.id) {
      result = await updateSpecialHours(initialData.id, formData)
    } else {
      result = await createSpecialHours(formData)
    }

    setLoading(false)

    if (result.error) {
      toast.error(result.error)
    } else {
      toast.success(initialData ? 'Hours updated' : 'Exception created')
      onSave(hoursImpactNoticeFrom(result))
      onClose()
    }
  }
  
  const isSunday = date.getDay() === 0

  return (
    <>
    <ConfirmDialog
      open={showDeleteConfirm}
      onClose={() => setShowDeleteConfirm(false)}
      onConfirm={handleDeleteConfirmed}
      title="Delete Exception"
      message="This date goes back to the regular weekly hours. This cannot be undone."
      confirmLabel="Delete"
      tone="danger"
      loading={loading}
    />
    <Modal
      open={isOpen}
      onClose={onClose}
      title={`${initialData ? 'Edit Exception' : 'New Exception'}: ${formatDateInLondon(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`}
      width="lg"
      footer={
        <>
          {initialData ? (
            <Button
              type="button"
              variant="danger"
              onClick={() => setShowDeleteConfirm(true)}
              disabled={loading || !canManage}
              icon={<Icon name="trash" size={16} />}
              className="sm:mr-auto"
            >
              Delete
            </Button>
          ) : null}
          <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button type="button" variant="primary" onClick={handleSubmit} disabled={loading || !canManage} loading={loading}>
            {initialData ? 'Save Changes' : 'Create Exception'}
          </Button>
        </>
      }
    >
      <div className="space-y-6">
        {/* Main Status Toggles */}
        <Card variant="secondary">
          <div className="flex flex-wrap gap-6">
          <Checkbox
            label="Venue Closed"
            checked={isClosed}
            onChange={(checked) => {
              setIsClosed(checked)
              if (checked) {
                setIsKitchenClosed(true)
                setIsLunchClosed(true)
              }
            }}
            disabled={!canManage}
          />
          <Checkbox
            label="Kitchen Closed"
            checked={isKitchenClosed}
            onChange={(checked) => setIsKitchenClosed(checked)}
            disabled={!canManage || isClosed}
          />
          {isSunday && (
             <Checkbox
               label="Sunday Lunch Closed"
               checked={isLunchClosed}
               onChange={(checked) => setIsLunchClosed(checked)}
               disabled={!canManage || isClosed}
             />
          )}
          </div>
        </Card>

        {/* Venue Hours */}
        {!isClosed && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
             <div>
                <SubHeading as="h3" className="mb-2">Venue Hours</SubHeading>
                <div className="flex gap-2">
                  <div className="flex-1">
                    <Input
                      label="Opens"
                      type="time" 
                      value={opens} 
                      onChange={e => setOpens(e.target.value)} 
                      disabled={!canManage}
                    />
                  </div>
                  <div className="flex-1">
                    <Input
                      label="Closes"
                      type="time" 
                      value={closes} 
                      onChange={e => setCloses(e.target.value)} 
                      disabled={!canManage}
                    />
                  </div>
                </div>
             </div>

             <div>
                <SubHeading as="h3" className="mb-2">Kitchen Hours</SubHeading>
                <div className="flex gap-2">
                  <div className="flex-1">
                    <Input
                      label="Opens"
                      type="time" 
                      value={kitchenOpens} 
                      onChange={e => setKitchenOpens(e.target.value)} 
                      disabled={!canManage || isKitchenClosed}
                    />
                  </div>
                  <div className="flex-1">
                    <Input
                      label="Closes"
                      type="time" 
                      value={kitchenCloses} 
                      onChange={e => setKitchenCloses(e.target.value)} 
                      disabled={!canManage || isKitchenClosed}
                    />
                  </div>
                </div>
             </div>
          </div>
        )}

        {/* Food services: a split day (lunch, a break, then dinner) inside the kitchen hours */}
        {showServices && (
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <SubHeading as="h3">Food Service Times</SubHeading>
              {canManage && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  icon={<Icon name="plus" size={14} />}
                  onClick={() => {
                    setServicesEdited(true)
                    setScheduleConfig(
                      applyServiceWindows(scheduleConfig, withAddedService(services, kitchenOpens, kitchenCloses)),
                    )
                  }}
                >
                  Add a Service
                </Button>
              )}
            </div>
            <p className="mb-2 text-sm text-text-muted">
              When food can be booked, inside the kitchen hours. Add a second service for a break in
              the middle, for example lunch 12:00 to 15:00 and dinner 16:00 to 21:00.
            </p>
            <ServiceWindowList
              dayLabel={formatDateInLondon(date, { weekday: 'long', day: 'numeric', month: 'long' })}
              services={services}
              kitchenOpens={kitchenOpens || null}
              kitchenCloses={kitchenCloses || null}
              editable={canManage}
              onChange={next => {
                setServicesEdited(true)
                setScheduleConfig(applyServiceWindows(scheduleConfig, next))
              }}
            />
          </div>
        )}

        {/* Sunday Lunch Hours (Only show if Sunday) */}
        {!isClosed && isSunday && (
          <Card className="bg-cat-5-soft">
             <SubHeading as="h3" className="mb-2 text-cat-5-fg">Sunday Lunch Service</SubHeading>
             <div className="flex gap-4 items-end">
                <div className="flex-1">
                  <Input
                    label="Starts"
                    type="time" 
                    value={sundayLunchOpens} 
                    onChange={e => handleLunchTimeChange('start', e.target.value)} 
                    disabled={!canManage || isLunchClosed}
                  />
                </div>
                <div className="flex-1">
                  <Input
                    label="Ends"
                    type="time" 
                    value={sundayLunchCloses} 
                    onChange={e => handleLunchTimeChange('end', e.target.value)} 
                    disabled={!canManage || isLunchClosed}
                  />
                </div>
             </div>
             <p className="text-xs text-cat-5-fg mt-2">
               Controls the &quot;Sunday Lunch&quot; booking slot availability.
             </p>
          </Card>
        )}

        {/* Note */}
        <div>
          <Input
            label="Reason / Note"
            placeholder="e.g. Bank Holiday, Private Event"
            value={note}
            onChange={e => setNote(e.target.value)}
            disabled={!canManage}
          />
        </div>

      </div>
    </Modal>
    </>
  )
}
