import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '@/ds/shell/Sidebar'
import { NAV_GROUPS } from '@/ds/shell/SidebarNav'

vi.mock('next/navigation', () => ({
  usePathname: () => '/feedback-inbox',
}))

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: Omit<ComponentPropsWithoutRef<'a'>, 'href'> & {
    href: string | { toString: () => string }
    children: ReactNode
  }) => (
    <a href={typeof href === 'string' ? href : href.toString()} {...rest} onClick={event => { rest.onClick?.(event); event.preventDefault() }}>
      {children}
    </a>
  ),
}))

describe('Sidebar', () => {
  it('keeps the desktop nav scrollable with the user footer pinned outside it', () => {
    const { container } = render(
      <Sidebar
        navGroups={NAV_GROUPS}
        userName="peter"
        userRole="Super Admin"
        onSignOut={vi.fn()}
        isSigningOut={false}
      />,
    )

    const scrollContainer = container.querySelector('.ds-sidebar-scroll')
    const footer = container.querySelector('.ds-sidebar-footer')

    expect(scrollContainer).toBeInTheDocument()
    expect(scrollContainer).toHaveClass(
      'flex-1',
      'min-h-0',
      'overflow-y-auto',
      'overflow-x-hidden',
      'py-0.5',
    )
    expect(scrollContainer).not.toHaveClass('overflow-hidden')

    expect(footer).toBeInTheDocument()
    expect(footer).toHaveClass('shrink-0')
    expect(scrollContainer).not.toContainElement(footer as HTMLElement)
    expect(footer).toHaveTextContent('Super Admin')

    for (const label of NAV_GROUPS.flatMap((group) => group.items.map((item) => item.label))) {
      expect(screen.getByRole('link', { name: label })).toBeInTheDocument()
    }
  })
})


describe('transient menu expansion', () => {
  it('closes after selection even while the selected link retains focus', () => {
    const { container } = render(<Sidebar navGroups={NAV_GROUPS} />)
    const panel = container.querySelector('.ds-sidebar') as HTMLElement
    const link = screen.getByRole('link', { name: 'Table Bookings' })
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    expect(panel).toHaveAttribute('data-expanded', 'true')
    fireEvent.click(link)
    expect(panel).toHaveAttribute('data-expanded', 'false')
    // Focus on the next keyboard destination must still reveal the labels.
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    expect(panel).toHaveAttribute('data-expanded', 'true')
  })

  it('preserves native modified clicks without dismissing the menu', () => {
    const { container } = render(<Sidebar navGroups={NAV_GROUPS} />)
    const link = screen.getByRole('link', { name: 'Events' })
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    fireEvent.click(link, { ctrlKey: true })
    expect(container.querySelector('.ds-sidebar')).toHaveAttribute('data-expanded', 'true')
  })
})


describe('hover navigation', () => {
  it('opens on pointer entry and closes on leave even with a focused link', () => {
    const { container } = render(<Sidebar navGroups={NAV_GROUPS} />)
    const panel = container.querySelector('.ds-sidebar') as HTMLElement
    vi.useFakeTimers()
    fireEvent.pointerEnter(panel, { pointerType: 'mouse' })
    act(() => { vi.advanceTimersByTime(200) })
    vi.useRealTimers()
    expect(panel).toHaveAttribute('data-expanded', 'true')
    screen.getByRole('link', { name: 'Dashboard' }).focus()
    fireEvent.pointerLeave(panel, { pointerType: 'mouse' })
    expect(panel).toHaveAttribute('data-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Find or go to' })).not.toBeInTheDocument()
  })
})


// jsdom has no PointerEvent, and React reads pointerType from the native event.
// Without this shim every pointer event arrives with no pointerType, so a touch
// could not be told apart from a mouse.
class TestPointerEvent extends MouseEvent {
  pointerType: string
  pointerId: number
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerType = init.pointerType ?? 'mouse'
    this.pointerId = init.pointerId ?? 1
  }
}

describe('touch screens wide enough for the rail', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'PointerEvent', { value: TestPointerEvent, configurable: true })
  })

  // A tap on a touch screen fires pointerenter, pointerdown, pointerup and then
  // pointerleave, because a finger cannot hover, and only then the click.
  function tap(element: HTMLElement, panel: HTMLElement) {
    fireEvent.pointerEnter(panel, { pointerType: 'touch' })
    fireEvent.pointerDown(element, { pointerType: 'touch' })
    fireEvent.pointerUp(element, { pointerType: 'touch' })
    fireEvent.pointerLeave(panel, { pointerType: 'touch' })
    fireEvent.click(element)
  }

  it('opens from the menu button and stays open while the menu is used', () => {
    const { container } = render(<Sidebar navGroups={NAV_GROUPS} onToggleGroup={vi.fn()} />)
    const panel = container.querySelector('.ds-sidebar') as HTMLElement
    const toggle = screen.getByRole('button', { name: 'Open menu' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    tap(toggle, panel)
    expect(panel).toHaveAttribute('data-expanded', 'true')

    // Tapping a group heading inside the open menu used to shut the menu,
    // because the touch pointerleave after every tap counted as leaving it.
    tap(screen.getByRole('button', { name: 'Collapse Operations' }), panel)
    expect(panel).toHaveAttribute('data-expanded', 'true')
  })

  it('keeps one toggle mounted that reports its state and closes the menu', () => {
    const { container } = render(<Sidebar navGroups={NAV_GROUPS} />)
    const panel = container.querySelector('.ds-sidebar') as HTMLElement
    tap(screen.getByRole('button', { name: 'Open menu' }), panel)
    const close = screen.getByRole('button', { name: 'Close menu' })
    expect(close).toHaveAttribute('aria-expanded', 'true')
    tap(close, panel)
    expect(panel).toHaveAttribute('data-expanded', 'false')
  })

  it('closes when the page beside the menu is tapped', () => {
    const { container } = render(
      <div>
        <Sidebar navGroups={NAV_GROUPS} />
        <p>Page content</p>
      </div>,
    )
    const panel = container.querySelector('.ds-sidebar') as HTMLElement
    tap(screen.getByRole('button', { name: 'Open menu' }), panel)
    expect(panel).toHaveAttribute('data-expanded', 'true')
    fireEvent.pointerDown(screen.getByText('Page content'), { pointerType: 'touch' })
    expect(panel).toHaveAttribute('data-expanded', 'false')
  })

  it('closes on Escape and after a page is chosen', () => {
    const { container } = render(<Sidebar navGroups={NAV_GROUPS} />)
    const panel = container.querySelector('.ds-sidebar') as HTMLElement
    tap(screen.getByRole('button', { name: 'Open menu' }), panel)
    fireEvent.keyDown(screen.getByRole('link', { name: 'Events' }), { key: 'Escape' })
    expect(panel).toHaveAttribute('data-expanded', 'false')
    tap(screen.getByRole('button', { name: 'Open menu' }), panel)
    tap(screen.getByRole('link', { name: 'Events' }), panel)
    expect(panel).toHaveAttribute('data-expanded', 'false')
  })
})

describe('hover intent', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'PointerEvent', { value: TestPointerEvent, configurable: true })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not open when the mouse only brushes past the rail', () => {
    vi.useFakeTimers()
    const { container } = render(<Sidebar navGroups={NAV_GROUPS} />)
    const panel = container.querySelector('.ds-sidebar') as HTMLElement
    fireEvent.pointerEnter(panel, { pointerType: 'mouse' })
    act(() => { vi.advanceTimersByTime(60) })
    expect(panel).toHaveAttribute('data-expanded', 'false')
    fireEvent.pointerLeave(panel, { pointerType: 'mouse' })
    act(() => { vi.advanceTimersByTime(500) })
    expect(panel).toHaveAttribute('data-expanded', 'false')
  })
})
