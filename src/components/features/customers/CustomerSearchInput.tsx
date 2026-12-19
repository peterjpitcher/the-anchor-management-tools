'use client'

import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useId } from 'react'
// Headless UI's Portal (not react-dom's createPortal): a DS Modal is a Headless UI Dialog, which
// makes everything outside it inert and treats a click there as a click outside. Its own Portal
// registers with the open dialog, so the list stays clickable inside a modal.
import { Portal } from '@headlessui/react'
import { createClient } from '@/lib/supabase/client'
import { Button, Input, Icon, SHELL_MEDIA_QUERY, Spinner } from '@/ds'
import { cn } from '@/lib/utils'
import { buildCustomerSearchFilter } from './customerSearchFilters'

interface Customer {
  id: string
  first_name: string
  last_name: string | null
  mobile_number: string | null
  email: string | null
}

interface CustomerSearchInputProps {
  onCustomerSelect: (customer: Customer | null) => void
  selectedCustomerId?: string | null
  placeholder?: string
  excludeCustomerIds?: string[] | Set<string>
  highlightCustomerIds?: string[] | Set<string>
  highlightLabel?: string
  /**
   * Set by a wrapping DS Field (every caller has one), which clones its child with an id and
   * the ids of its hint and error. They are passed to the text field so the Field's label names
   * it; without them the label pointed at an element that did not exist.
   */
  id?: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
}

/** The columns the picker shows. Search and the initial load both read only these. */
const CUSTOMER_COLUMNS = 'id, first_name, last_name, mobile_number, email'

function customerName(customer: Customer): string {
  return [customer.first_name, customer.last_name ?? ''].filter(Boolean).join(' ')
}

type ListPosition = { top: number; left: number; width: number }

/**
 * A type-ahead customer picker built as an ARIA combobox: the text field is the combobox and
 * the results are a listbox portalled to the end of the page, so a modal or card with
 * `overflow: hidden` cannot clip them. Arrow keys move through the results, Enter picks one
 * and Escape closes the list.
 */
export default function CustomerSearchInput({
  onCustomerSelect,
  selectedCustomerId,
  placeholder = 'Search by name or phone...',
  excludeCustomerIds,
  highlightCustomerIds,
  highlightLabel = 'Preferred',
  id,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
}: CustomerSearchInputProps) {
  const [searchTerm, setSearchTerm] = useState('')
  const [searchResults, setSearchResults] = useState<Customer[]>([])
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null)
  const [isSearching, setIsSearching] = useState(false)
  const [showDropdown, setShowDropdown] = useState(false)
  const [searchError, setSearchError] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [listPosition, setListPosition] = useState<ListPosition | null>(null)
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Each search takes a number; a reply that is not the latest one is dropped, so a slow
  // answer to "jo" cannot overwrite the answer to "john".
  const requestCounter = useRef(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [supabase] = useState(() => createClient())
  const listboxId = `customer-search-listbox-${useId()}`
  const optionId = (index: number) => `${listboxId}-option-${index}`

  const excludedIds = useMemo(() => {
    if (!excludeCustomerIds) return null
    return excludeCustomerIds instanceof Set
      ? excludeCustomerIds
      : new Set(excludeCustomerIds)
  }, [excludeCustomerIds])

  const highlightedIds = useMemo(() => {
    if (!highlightCustomerIds) return null
    return highlightCustomerIds instanceof Set
      ? highlightCustomerIds
      : new Set(highlightCustomerIds)
  }, [highlightCustomerIds])

  const closeList = useCallback(() => {
    setShowDropdown(false)
    setActiveIndex(-1)
  }, [])

  // Load the selected customer when an id is given (or changes).
  useEffect(() => {
    if (!selectedCustomerId) {
      setSelectedCustomer(null)
      setSearchTerm('')
      setSearchResults([])
      closeList()
      return
    }

    let cancelled = false
    void (async () => {
      const { data, error } = await supabase
        .from('customers')
        .select(CUSTOMER_COLUMNS)
        .eq('id', selectedCustomerId)
        .single()
      const customer = data as Customer | null
      if (cancelled || error || !customer) return
      setSelectedCustomer(customer)
      setSearchTerm(customerName(customer))
    })()
    return () => {
      cancelled = true
    }
  }, [selectedCustomerId, supabase, closeList])

  // Stop a pending search, and ignore any reply in flight, once the picker unmounts.
  useEffect(() => {
    return () => {
      if (searchTimeout.current) clearTimeout(searchTimeout.current)
      requestCounter.current += 1
    }
  }, [])

  // Close the list on a press outside the field and the (portalled) list.
  useEffect(() => {
    if (!showDropdown) return
    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node
      if (containerRef.current?.contains(target) || listRef.current?.contains(target)) return
      closeList()
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [showDropdown, closeList])

  // Keep the portalled list under the field while the page or a modal scrolls.
  useLayoutEffect(() => {
    if (!showDropdown) return
    function place() {
      const rect = inputRef.current?.getBoundingClientRect()
      if (!rect) return
      setListPosition({ top: rect.bottom + 4, left: rect.left, width: rect.width })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [showDropdown])

  // Keep the highlighted option in view as the arrow keys move through a long list.
  useEffect(() => {
    if (activeIndex < 0) return
    const option = document.getElementById(optionId(activeIndex))
    option?.scrollIntoView?.({ block: 'nearest' })
    // optionId only depends on listboxId, which never changes.
  }, [activeIndex])

  const searchCustomers = async (term: string) => {
    const trimmedTerm = term.trim()
    const requestId = ++requestCounter.current
    if (trimmedTerm.length < 2) {
      setSearchResults([])
      closeList()
      setSearchError(false)
      setIsSearching(false)
      return
    }

    setIsSearching(true)
    setSearchError(false)

    const { data, error } = await supabase
      .from('customers')
      .select(CUSTOMER_COLUMNS)
      // Placeholder rows (anonymised or system customers) are not people anyone should pick.
      .eq('is_placeholder', false)
      .or(buildCustomerSearchFilter(trimmedTerm))
      .order('first_name', { ascending: true })
      .limit(10)

    if (requestId !== requestCounter.current) return

    if (!error) {
      const results = (data as Customer[] | null) ?? []
      const filtered = results.filter((customer) => {
        if (!excludedIds) return true
        if (selectedCustomerId && customer.id === selectedCustomerId) return true
        return !excludedIds.has(customer.id)
      })
      setSearchResults(filtered)
    } else {
      setSearchResults([])
      setSearchError(true)
    }
    setActiveIndex(-1)
    setShowDropdown(true)
    setIsSearching(false)
  }

  const handleSearchChange = (value: string) => {
    setSearchTerm(value)
    setSearchError(false)

    if (searchTimeout.current) {
      clearTimeout(searchTimeout.current)
    }

    // Clear selection if user is typing
    if (selectedCustomer) {
      setSelectedCustomer(null)
      onCustomerSelect(null)
    }

    // Debounce search: a longer delay on the phone layout for better performance
    const isPhoneLayout =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(SHELL_MEDIA_QUERY).matches
    const delay = isPhoneLayout ? 500 : 300
    searchTimeout.current = setTimeout(() => {
      searchTimeout.current = null
      void searchCustomers(value)
    }, delay)
  }

  const handleCustomerSelect = (customer: Customer) => {
    setSelectedCustomer(customer)
    setSearchTerm(customerName(customer))
    closeList()
    onCustomerSelect(customer)
  }

  const clearSelection = () => {
    if (searchTimeout.current) {
      clearTimeout(searchTimeout.current)
      searchTimeout.current = null
    }
    requestCounter.current += 1
    setIsSearching(false)
    setSelectedCustomer(null)
    setSearchTerm('')
    setSearchResults([])
    setSearchError(false)
    closeList()
    onCustomerSelect(null)
    inputRef.current?.focus()
  }

  const listOpen = showDropdown && !selectedCustomer && searchTerm.trim().length >= 2
  const optionsOpen = listOpen && searchResults.length > 0
  const messageOpen = listOpen && searchResults.length === 0 && !isSearching

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case 'ArrowDown': {
        if (searchResults.length === 0 || selectedCustomer) return
        event.preventDefault()
        if (!showDropdown) {
          setShowDropdown(true)
          setActiveIndex(0)
          return
        }
        setActiveIndex((index) => (index + 1) % searchResults.length)
        return
      }
      case 'ArrowUp': {
        if (searchResults.length === 0 || selectedCustomer) return
        event.preventDefault()
        if (!showDropdown) {
          setShowDropdown(true)
          setActiveIndex(searchResults.length - 1)
          return
        }
        setActiveIndex((index) => (index <= 0 ? searchResults.length - 1 : index - 1))
        return
      }
      case 'Enter': {
        if (!optionsOpen || activeIndex < 0) return
        // Picks the highlighted customer rather than submitting the surrounding form.
        event.preventDefault()
        handleCustomerSelect(searchResults[activeIndex])
        return
      }
      case 'Escape': {
        if (!listOpen) return
        // Close only the list; a modal around the picker stays open.
        event.preventDefault()
        event.stopPropagation()
        closeList()
        return
      }
      default:
        return
    }
  }

  const panelStyle = listPosition
    ? { position: 'fixed' as const, top: listPosition.top, left: listPosition.left, width: listPosition.width }
    : undefined

  return (
    <div className="relative" ref={containerRef}>
      {/* A DS Input, so the picker matches the fields beside it (height, text, radius, focus). */}
      <div className="relative">
        <Input
          ref={inputRef}
          id={id}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={optionsOpen}
          aria-controls={optionsOpen ? listboxId : undefined}
          aria-activedescendant={optionsOpen && activeIndex >= 0 ? optionId(activeIndex) : undefined}
          value={searchTerm}
          onChange={(e) => handleSearchChange(e.target.value)}
          onKeyDown={handleKeyDown}
          icon={
            isSearching ? (
              <Spinner size="sm" />
            ) : selectedCustomer ? (
              <Icon name="check" size={16} className="text-success" />
            ) : (
              <Icon name="search" size={16} />
            )
          }
          className="pr-16"
          placeholder={placeholder}
          autoComplete="off"
          autoCorrect="off"
          spellCheck="false"
        />
        {(searchTerm || selectedCustomer) && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={clearSelection}
            className="absolute right-1 top-1/2 -translate-y-1/2 text-text-soft hover:text-text max-shell:right-0"
          >
            Clear
          </Button>
        )}
      </div>

      {/* Selected Customer Display */}
      {selectedCustomer && (
        <div className="mt-2 rounded-default bg-primary-soft p-3">
          <div className="flex items-start justify-between">
            <div className="min-w-0 flex-1">
              <p className="font-medium text-text text-sm sm:text-base">
                {customerName(selectedCustomer)}
              </p>
              {selectedCustomer.mobile_number && (
                <p className="text-xs sm:text-sm text-text-muted flex items-center mt-1">
                  <Icon name="phone" size={12} className="sm:h-4 sm:w-4 mr-1 flex-shrink-0" />
                  <span className="truncate">{selectedCustomer.mobile_number}</span>
                </p>
              )}
              {selectedCustomer.email && (
                <p className="text-xs sm:text-sm text-text-muted truncate">{selectedCustomer.email}</p>
              )}
            </div>
          </div>
        </div>
      )}

      {(optionsOpen || messageOpen) && (
        <Portal>
          {optionsOpen ? (
            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              aria-label="Matching customers"
              style={panelStyle}
              className="z-50 bg-surface shadow-lg rounded-lg border border-border max-h-60 sm:max-h-80 overflow-auto"
            >
              {searchResults.map((customer, index) => (
                <div
                  key={customer.id}
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === activeIndex}
                  // Keeps focus in the text field, so the list does not close before the click lands.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => handleCustomerSelect(customer)}
                  className={cn(
                    'w-full cursor-pointer text-left px-4 py-3 sm:py-2 border-b border-border last:border-b-0 min-h-touch sm:min-h-0',
                    index === activeIndex && 'bg-surface-hover',
                  )}
                >
                  <div className="flex items-center">
                    <Icon name="user" size={20} className="text-text-subtle mr-3 flex-shrink-0" />
                    <div className="flex-1">
                      <p className="text-sm sm:text-base font-medium text-text">
                        {customerName(customer)}
                      </p>
                      <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3 text-xs sm:text-sm text-text-muted mt-0.5">
                        {customer.mobile_number && (
                          <span className="flex items-center">
                            <Icon name="phone" size={12} className="mr-1 flex-shrink-0" />
                            <span className="truncate">{customer.mobile_number}</span>
                          </span>
                        )}
                        {customer.email && (
                          <span className="truncate max-w-[200px] sm:max-w-none">{customer.email}</span>
                        )}
                        {highlightedIds?.has(customer.id) && (
                          <span className="flex items-center text-xs sm:text-sm text-primary font-medium">
                            • {highlightLabel}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div
              ref={listRef}
              style={panelStyle}
              className="z-50 bg-surface shadow-lg rounded-lg border border-border p-4"
            >
              <p className={searchError ? 'text-sm text-danger-fg text-center' : 'text-sm text-text-muted text-center'} role={searchError ? 'alert' : 'status'}>
                {searchError ? 'Customer search failed. Please try again.' : 'No customers match this search'}
              </p>
            </div>
          )}
        </Portal>
      )}
    </div>
  )
}
