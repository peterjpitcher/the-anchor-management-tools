import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
// The pure entry point: the default one unmounts after every test, and three of the tests here read
// one shared render. Nothing is unmounted for us, so every render below is paired with a cleanup.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react/pure'

/**
 * The four Menu tabs follow the page contract: one title (the sidebar label, "Menu Management")
 * with the tab named in the subtitle, the MENU_NAV tab row, no back button (the tabs are the section's top level), header
 * actions in the header, and a failed load shown as an error rather than an empty list.
 *
 * Buttons and labelled filters are looked up inside the part of the page they live in (the header,
 * the filter bar, a column's header cell, the table's rows), not across the whole page. Naming a
 * button reads its `labels`, and jsdom answers each read by walking the whole document, checking
 * every label on the way. On a full page of ingredients that made one whole-page lookup cost about
 * a second on a quiet machine, far more than drawing the page.
 */

const pathnameMock = vi.hoisted(() => ({ current: '/menu-management' }))
const listMenuDishesMock = vi.hoisted(() => vi.fn())
const listMenuIngredientsMock = vi.hoisted(() => vi.fn())
const listMenuRecipesMock = vi.hoisted(() => vi.fn())
const getMenuIngredientPricesMock = vi.hoisted(() => vi.fn())
const getMenuDishDetailMock = vi.hoisted(() => vi.fn())

// Stable, as Next's router is: the Overview re-runs its load effect when the router changes.
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => pathnameMock.current,
  useSearchParams: () => new URLSearchParams(),
}))

// A stable permissions object, as the real context provides: the pages re-run their load
// effect when hasPermission changes identity.
const permissions = vi.hoisted(() => ({ hasPermission: () => true, loading: false }))
vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => permissions,
}))

vi.mock('@/app/actions/menu-management', () => ({
  listMenuDishes: listMenuDishesMock,
  listMenuIngredients: listMenuIngredientsMock,
  listMenuRecipes: listMenuRecipesMock,
  toggleDishActive: vi.fn(),
  updateDishPrice: vi.fn(),
  deleteMenuDish: vi.fn(),
  createMenuDish: vi.fn(),
  updateMenuDish: vi.fn(),
  getMenuDishDetail: getMenuDishDetailMock,
  verifyDishAllergens: vi.fn(),
  deleteMenuIngredient: vi.fn(),
  updateIngredientPackCost: vi.fn(),
  toggleIngredientActive: vi.fn(),
  toggleIngredientDietaryFlag: vi.fn(),
  getMenuIngredientPrices: getMenuIngredientPricesMock,
  createMenuIngredient: vi.fn(),
  updateMenuIngredient: vi.fn(),
  createMenuRecipe: vi.fn(),
  updateMenuRecipe: vi.fn(),
  deleteMenuRecipe: vi.fn(),
}))

vi.mock('@/app/actions/ai-menu-parsing', () => ({
  reviewIngredientWithAI: vi.fn(),
}))

import MenuManagementClient from '@/app/(authenticated)/menu-management/_components/MenuManagementClient'
import MenuDishesPage from '@/app/(authenticated)/menu-management/dishes/page'
import MenuIngredientsPage from '@/app/(authenticated)/menu-management/ingredients/page'
import MenuRecipesPage from '@/app/(authenticated)/menu-management/recipes/page'

const dish = {
  id: 'dish-1',
  name: 'Fish and Chips',
  description: 'Beer battered cod',
  selling_price: 16,
  portion_cost: 4,
  gp_pct: 0.75,
  target_gp_pct: 0.7,
  is_gp_alert: false,
  is_active: true,
  is_sunday_lunch: false,
  dietary_flags: [],
  allergen_flags: ['fish'],
  assignments: [{ menu_code: 'website_food', menu_name: 'Website', category_code: 'mains', category_name: 'Mains', sort_order: 0 }],
  ingredients: [],
  recipes: [],
}

const ingredient = {
  id: 'ing-1',
  name: 'Cod fillet',
  default_unit: 'portion',
  storage_type: 'frozen',
  purchase_department: 'kitchen',
  pack_cost: 20,
  portions_per_pack: 10,
  wastage_pct: 0,
  allergens: ['fish'],
  dietary_flags: [],
  is_active: true,
  dishes: [],
}

const recipe = {
  id: 'rec-1',
  name: 'Tartare sauce',
  yield_quantity: 10,
  yield_unit: 'portion',
  portion_cost: 0.2,
  allergen_flags: ['eggs'],
  dietary_flags: [],
  is_active: true,
  ingredients: [],
  usage: [],
}

/**
 * The page header: the block PageLayout draws round the title, the header actions and the tab row.
 * PageLayout draws the title twice (phone and desktop) and the header is not a landmark, so walk
 * up from the first title to the block that also holds the tabs.
 */
function pageHeader(): HTMLElement {
  let block = screen.getAllByRole('heading', { level: 1, name: 'Menu Management' })[0].parentElement
  while (block && !block.querySelector('[role="tablist"]')) block = block.parentElement
  if (!block) throw new Error('the page title has no header block with the tab row in it')
  return block
}

/**
 * The filter bar above the table. Not a landmark either, so walk up from the search box to the
 * block that also holds the filters.
 */
function filterBar(): HTMLElement {
  let block = screen.getByPlaceholderText(/^Search /).parentElement
  while (block && !block.querySelector('select')) block = block.parentElement
  if (!block) throw new Error('the search box has no filter bar with a filter in it')
  return block
}

/**
 * A column's sort button, looked up inside that column's header cell. Naming a header cell reads no
 * `labels`, so this names one button, not every button on the page.
 */
function sortButton(column: string): HTMLElement {
  return within(screen.getByRole('columnheader', { name: column })).getByRole('button', { name: column })
}

/** The rows of the page's one table, where the row actions live. */
function tableRows(): HTMLElement {
  const rows = screen.getByRole('table').querySelector('tbody')
  if (!rows) throw new Error('the table has no rows')
  return rows
}

function expectMenuChrome(subtitle: RegExp): void {
  expect(screen.getAllByRole('heading', { level: 1, name: 'Menu Management' }).length).toBeGreaterThan(0)
  expect(screen.getAllByText(subtitle).length).toBeGreaterThan(0)
  for (const tab of ['Overview', 'Dishes', 'Recipes', 'Ingredients']) {
    expect(screen.getAllByRole('tab', { name: tab }).length).toBeGreaterThan(0)
  }
  // Page-wide on purpose: narrowed to the header, a back button drawn anywhere else would pass.
  expect(screen.queryByRole('button', { name: /back to/i })).not.toBeInTheDocument()
  expect(screen.queryByRole('navigation', { name: /breadcrumbs/i })).not.toBeInTheDocument()
}

/** What every page loads, and the browser pieces jsdom lacks. */
function stubPage(): void {
  listMenuDishesMock.mockResolvedValue({ data: [dish], target_gp_pct: 0.7 })
  listMenuIngredientsMock.mockResolvedValue({ data: [ingredient] })
  listMenuRecipesMock.mockResolvedValue({ data: [recipe] })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })),
  )
  // Desktop width: the drawers ask SHELL_MEDIA_QUERY whether they are on a phone.
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  )
}

/** Takes the page down and undoes stubPage. */
function clearPage(): void {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
}

/** The Overview as the server page draws it: dishes and menus already read and passed in. */
function renderOverview(initialDishes: { data: Record<string, unknown>[] | null; target_gp_pct: number | null; error: string | null } = {
  data: [dish], target_gp_pct: 0.7, error: null,
}): void {
  render(
    <MenuManagementClient
      initialDishes={initialDishes}
      initialMenus={[{ id: 'menu-1', code: 'website_food', name: 'Website', categories: [{ id: 'cat-1', code: 'mains', name: 'Mains' }] }]}
    />,
  )
}

/** The Overview's dish table: the one with the active-status column. */
function overviewDishTable(): HTMLElement {
  const table = screen.getByRole('columnheader', { name: 'Active status' }).closest('table')
  if (!table) throw new Error('the Active status column is not in a table')
  return table
}

/** The value line of the DS Stat with this label. */
function statValue(label: string): HTMLElement {
  // A span: the Overview's GP Status filter has an option with the same words.
  const value = screen.getByText(label, { selector: 'span' }).nextElementSibling
  if (!(value instanceof HTMLElement)) throw new Error(`No value for stat ${label}`)
  return value
}

/** Thirty dishes whose GP falls as the name rises, so loading (lowest GP first) reverses the names. */
function thirtyDishes() {
  return Array.from({ length: 30 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0')
    return {
      ...dish,
      id: `dish-${n}`,
      name: `Dish ${n}`,
      description: null,
      gp_pct: 0.9 - i * 0.01,
    }
  })
}

// None of these changes the page, so they read one render of the Overview between them. The
// render is made in beforeAll, which runs before any beforeEach, so it sets up its own data.
describe('Menu tabs follow the page contract: the Overview, read from one render', () => {
  beforeAll(() => {
    stubPage()
    pathnameMock.current = '/menu-management'
    renderOverview()
  })

  afterAll(clearPage)

  it('Overview: one Menu title, tab row, header actions and the figures grid', async () => {
    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    expectMenuChrome(/^Overview: /)
    const header = within(pageHeader())
    expect(header.getAllByRole('button', { name: 'Export CSV' }).length).toBeGreaterThan(0)
    expect(header.getAllByRole('button', { name: 'Refresh' }).length).toBeGreaterThan(0)
    expect(screen.getByText('Total Dishes')).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Active status' })).toBeInTheDocument()
  })

  it('Overview: no quick-link cards repeating the tabs', async () => {
    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    for (const href of ['/menu-management/dishes', '/menu-management/recipes', '/menu-management/ingredients']) {
      const links = Array.from(document.querySelectorAll(`a[href="${href}"]`))
      expect(links.length).toBeGreaterThan(0)
      for (const link of links) expect(link).toHaveAttribute('role', 'tab')
    }
    expect(screen.queryByText('Set selling prices and assign to menus.')).not.toBeInTheDocument()
  })

  it('Overview: draws the dishes it was given without reading anything on mount', async () => {
    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    expect(listMenuDishesMock).not.toHaveBeenCalled()
    expect(listMenuIngredientsMock).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(within(overviewDishTable()).getAllByRole('button', { name: 'Fish and Chips' }).length).toBeGreaterThan(0)
  })

  it('Overview: the costing figures carry their colour', async () => {
    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    // No dish below target is good news; a dish with no costing needs attention.
    expect(statValue('Below GP Target')).toHaveClass('text-success-fg')
    expect(statValue('Missing Costing')).toHaveClass('text-warning-fg')
  })
})

// Each of these loads its own data or changes the page, so each draws its own.
describe('Menu tabs follow the page contract', () => {
  beforeEach(stubPage)

  afterEach(clearPage)

  it('Overview: a failed first load is an error with a retry, never an empty menu', async () => {
    pathnameMock.current = '/menu-management'
    renderOverview({ data: null, target_gp_pct: null, error: 'Database unavailable' })

    expect(await screen.findByText('Database unavailable')).toBeInTheDocument()
    expectMenuChrome(/^Overview: /)
    expect(within(screen.getByRole('alert')).getByRole('button', { name: 'Try Again' })).toBeInTheDocument()
    expect(screen.queryByText('Total Dishes')).not.toBeInTheDocument()
  })

  it('Overview: Try Again after a failed first load reads the dishes again', async () => {
    pathnameMock.current = '/menu-management'
    renderOverview({ data: null, target_gp_pct: null, error: 'Database unavailable' })

    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Try Again' }))
    expect(await screen.findByText('Total Dishes')).toBeInTheDocument()
    expect(listMenuDishesMock).toHaveBeenCalledTimes(1)
  })

  it('Overview: the dish drawer loads ingredients and recipes once, on its first opening', async () => {
    pathnameMock.current = '/menu-management'
    getMenuDishDetailMock.mockResolvedValue({ data: { dish: { name: 'Fish and Chips', selling_price: 16, is_active: true }, ingredients: [], recipes: [], assignments: [] } })
    renderOverview()
    expect(listMenuIngredientsMock).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()

    fireEvent.click(within(overviewDishTable()).getAllByRole('button', { name: 'Fish and Chips' })[0])
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(listMenuIngredientsMock).toHaveBeenCalledTimes(1))
    expect(listMenuIngredientsMock).toHaveBeenCalledWith({ includeUsage: false })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/menu-management/recipes?summary=1')

    // The dish detail has filled the form, so Cancel closes without an unsaved-changes prompt.
    expect(await within(dialog).findByDisplayValue('Fish and Chips')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(within(overviewDishTable()).getAllByRole('button', { name: 'Fish and Chips' })[0])
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(listMenuIngredientsMock).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('Overview: a failed drawer load tries again on the next opening', async () => {
    pathnameMock.current = '/menu-management'
    getMenuDishDetailMock.mockResolvedValue({ data: { dish: { name: 'Fish and Chips', selling_price: 16, is_active: true }, ingredients: [], recipes: [], assignments: [] } })
    listMenuIngredientsMock.mockResolvedValueOnce({ error: 'Ingredients unavailable' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderOverview()

    fireEvent.click(within(overviewDishTable()).getAllByRole('button', { name: 'Fish and Chips' })[0])
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(listMenuIngredientsMock).toHaveBeenCalledTimes(1))

    // The dish detail has filled the form, so Cancel closes without an unsaved-changes prompt.
    expect(await within(dialog).findByDisplayValue('Fish and Chips')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(within(overviewDishTable()).getAllByRole('button', { name: 'Fish and Chips' })[0])
    await waitFor(() => expect(listMenuIngredientsMock).toHaveBeenCalledTimes(2))
  })

  it('Dishes: filters above the table, the allergen report as a header action', async () => {
    pathnameMock.current = '/menu-management/dishes'
    render(<MenuDishesPage />)

    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    expectMenuChrome(/^Dishes: /)
    expect(screen.getByPlaceholderText('Search dishes, menus, or ingredients...')).toBeInTheDocument()
    const filters = within(filterBar())
    expect(filters.getByLabelText('Menu')).toBeInTheDocument()
    expect(filters.getByLabelText('Status')).toBeInTheDocument()
    // Page-wide on purpose: this one checks the old control is gone from everywhere.
    expect(screen.queryByLabelText('Allergen report category')).not.toBeInTheDocument()
    const header = within(pageHeader())
    expect(header.getAllByRole('button', { name: 'Download PDF' }).length).toBeGreaterThan(0)
    expect(header.getAllByRole('button', { name: 'New Dish' }).length).toBeGreaterThan(0)
  })

  it('Dishes and Recipes: read ingredients without usage, not through the ingredients route', async () => {
    pathnameMock.current = '/menu-management/dishes'
    render(<MenuDishesPage />)
    await waitFor(() => expect(listMenuIngredientsMock).toHaveBeenCalledWith({ includeUsage: false }))
    cleanup()

    listMenuIngredientsMock.mockClear()
    pathnameMock.current = '/menu-management/recipes'
    render(<MenuRecipesPage />)
    await waitFor(() => expect(listMenuIngredientsMock).toHaveBeenCalledWith({ includeUsage: false }))
    expect(fetch).not.toHaveBeenCalledWith('/api/menu-management/ingredients')
  })

  it('Dishes: the costing figures carry their colour', async () => {
    pathnameMock.current = '/menu-management/dishes'
    listMenuDishesMock.mockResolvedValue({
      data: [{ ...dish, is_gp_alert: true, ingredients: [{ ingredient_id: 'ing-1', ingredient_name: 'Cod fillet', quantity: 1 }] }],
      target_gp_pct: 0.7,
    })
    render(<MenuDishesPage />)

    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    expect(statValue('Below GP Target')).toHaveClass('text-danger-fg')
    expect(statValue('Missing Costing')).toHaveClass('text-success-fg')
  })

  it('Dishes: a column sort orders the whole list, not just the page on screen', async () => {
    pathnameMock.current = '/menu-management/dishes'
    listMenuDishesMock.mockResolvedValue({ data: thirtyDishes(), target_gp_pct: 0.7 })
    render(<MenuDishesPage />)

    // Loaded lowest GP first: Dish 30 leads and Dish 01 is on page 2.
    expect(await screen.findByText('Dish 30')).toBeInTheDocument()
    expect(screen.queryByText('Dish 01')).not.toBeInTheDocument()

    fireEvent.click(sortButton('Dish'))

    expect(screen.getByText('Dish 01')).toBeInTheDocument()
    expect(screen.queryByText('Dish 30')).not.toBeInTheDocument()
    const header = sortButton('Dish').closest('th')
    expect(header).toHaveAttribute('aria-sort', 'ascending')

    fireEvent.click(sortButton('Dish'))
    expect(screen.getByText('Dish 30')).toBeInTheDocument()
    expect(screen.queryByText('Dish 01')).not.toBeInTheDocument()
    expect(header).toHaveAttribute('aria-sort', 'descending')
  })

  it('Ingredients: a worked-out column sort (dish count) orders the whole list, not just the page', async () => {
    pathnameMock.current = '/menu-management/ingredients'
    // Twenty-six ingredients, one more than a page of 25: Ing 01 is in the most dishes, Ing 26
    // in the fewest.
    listMenuIngredientsMock.mockResolvedValue({
      data: Array.from({ length: 26 }, (_, i) => {
        const n = String(i + 1).padStart(2, '0')
        return {
          ...ingredient,
          id: `ing-${n}`,
          name: `Ing ${n}`,
          dishes: Array.from({ length: 26 - i }, (_, d) => ({ dish_id: `d-${n}-${d}`, dish_name: `Dish ${d}` })),
        }
      }),
    })
    render(<MenuIngredientsPage />)

    // Sorted by name: Ing 01 leads and Ing 26 is on page 2.
    expect(await screen.findByText('Ing 01')).toBeInTheDocument()
    expect(screen.queryByText('Ing 26')).not.toBeInTheDocument()

    fireEvent.click(sortButton('Dishes'))

    // Fewest dishes first across all of them: Ing 26 comes onto page 1 and Ing 01 leaves it.
    expect(screen.getByText('Ing 26')).toBeInTheDocument()
    expect(screen.queryByText('Ing 01')).not.toBeInTheDocument()
    expect(sortButton('Dishes').closest('th')).toHaveAttribute('aria-sort', 'ascending')
  })

  it('Dishes: the allergen report menu downloads the chosen PDF', async () => {
    pathnameMock.current = '/menu-management/dishes'
    const clicked: string[] = []
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push(this.href)
      })
    render(<MenuDishesPage />)

    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    fireEvent.click(within(pageHeader()).getAllByRole('button', { name: 'Download PDF' })[0])
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Food' }))
    expect(clicked).toHaveLength(1)
    expect(clicked[0]).toContain('/api/menu-management/dishes/allergens/pdf?download=1&category=food')
    clickSpy.mockRestore()
  })

  it('Ingredients: the allergen report menu downloads one department', async () => {
    pathnameMock.current = '/menu-management/ingredients'
    const clicked: string[] = []
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push(this.href)
      })
    render(<MenuIngredientsPage />)

    expect(await screen.findAllByText('Cod fillet')).not.toHaveLength(0)
    fireEvent.click(within(pageHeader()).getAllByRole('button', { name: 'Download PDF' })[0])
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bar' }))
    expect(clicked).toHaveLength(1)
    expect(clicked[0]).toContain('/api/menu-management/ingredients/allergens/pdf?download=1&department=bar')
    clickSpy.mockRestore()
  })

  it('Ingredients: opening the price history loads it once', async () => {
    pathnameMock.current = '/menu-management/ingredients'
    getMenuIngredientPricesMock.mockResolvedValue({
      data: [{ id: 'p1', pack_cost: 18.5, effective_from: '2026-09-01', created_at: '2026-09-01T09:00:00Z' }],
    })
    render(<MenuIngredientsPage />)

    expect(await screen.findAllByText('Cod fillet')).not.toHaveLength(0)
    fireEvent.click(within(tableRows()).getAllByRole('button', { name: 'Prices' })[0])
    expect(await screen.findByText('£18.50 per pack')).toBeInTheDocument()
    expect(getMenuIngredientPricesMock).toHaveBeenCalledTimes(1)
    expect(getMenuIngredientPricesMock).toHaveBeenCalledWith('ing-1')
  })

  it('Ingredients: a failed price history load says so and retries on the next opening', async () => {
    pathnameMock.current = '/menu-management/ingredients'
    getMenuIngredientPricesMock
      .mockResolvedValueOnce({ error: 'Prices unavailable' })
      .mockResolvedValueOnce({
        data: [{ id: 'p1', pack_cost: 18.5, effective_from: '2026-09-01', created_at: '2026-09-01T09:00:00Z' }],
      })
    render(<MenuIngredientsPage />)

    expect(await screen.findAllByText('Cod fillet')).not.toHaveLength(0)
    const prices = within(tableRows()).getAllByRole('button', { name: 'Prices' })[0]
    fireEvent.click(prices)
    expect(await screen.findByText('Prices unavailable')).toBeInTheDocument()
    expect(screen.queryByText('No price history recorded yet')).not.toBeInTheDocument()

    fireEvent.click(prices)
    await waitFor(() => expect(screen.queryByText('Prices unavailable')).not.toBeInTheDocument())
    fireEvent.click(prices)
    expect(await screen.findByText('£18.50 per pack')).toBeInTheDocument()
    expect(getMenuIngredientPricesMock).toHaveBeenCalledTimes(2)
  })

  it('Dishes: the search box filters the list', async () => {
    pathnameMock.current = '/menu-management/dishes'
    render(<MenuDishesPage />)

    expect(await screen.findAllByText('Fish and Chips')).not.toHaveLength(0)
    fireEvent.change(screen.getByPlaceholderText('Search dishes, menus, or ingredients...'), {
      target: { value: 'lasagne' },
    })
    expect(screen.queryByText('Fish and Chips')).not.toBeInTheDocument()
    expect(screen.getByText('No dishes match these filters')).toBeInTheDocument()
  })

  it('Ingredients: allergen and dietary filters are real choices, not free text', async () => {
    pathnameMock.current = '/menu-management/ingredients'
    render(<MenuIngredientsPage />)

    expect(await screen.findAllByText('Cod fillet')).not.toHaveLength(0)
    expectMenuChrome(/^Ingredients: /)
    const allergens = within(filterBar()).getByLabelText('Allergens') as HTMLSelectElement
    expect(allergens.tagName).toBe('SELECT')
    fireEvent.change(allergens, { target: { value: 'milk' } })
    expect(screen.queryByText('Cod fillet')).not.toBeInTheDocument()
    fireEvent.change(allergens, { target: { value: 'fish' } })
    expect(screen.getAllByText('Cod fillet').length).toBeGreaterThan(0)
  })

  it('Recipes: small header actions, primary last', async () => {
    pathnameMock.current = '/menu-management/recipes'
    render(<MenuRecipesPage />)

    expect(await screen.findAllByText('Tartare sauce')).not.toHaveLength(0)
    expectMenuChrome(/^Recipes: /)
    const newRecipe = within(pageHeader()).getAllByRole('button', { name: 'New Recipe' })[0]
    expect(newRecipe.className).toContain('h-btn-h-sm')
  })

  it('Dishes: the dish drawer opens on its Overview tab with DS form blocks', async () => {
    pathnameMock.current = '/menu-management/dishes'
    render(<MenuDishesPage />)

    fireEvent.click((await within(pageHeader()).findAllByRole('button', { name: 'New Dish' }))[0])
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleDescription(
      'Cost a dish from its recipes and ingredients, then place it on menus',
    )
    expect(within(dialog).getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
    expect(within(dialog).getByRole('heading', { name: 'Dish Details' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Create Dish' })).toBeInTheDocument()
  })

  it('Ingredients: the new ingredient drawer says what it is for', async () => {
    pathnameMock.current = '/menu-management/ingredients'
    render(<MenuIngredientsPage />)

    fireEvent.click((await within(pageHeader()).findAllByRole('button', { name: 'New Ingredient' }))[0])
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleDescription('Add a new ingredient to the catalogue')
    // The allergen and dietary ticks are groups named by their legend, not a label on nothing.
    expect(within(dialog).getByRole('group', { name: 'Allergens' })).toBeInTheDocument()
    expect(within(dialog).getByRole('group', { name: 'Dietary Flags' })).toBeInTheDocument()
  })

  it('Recipes: the new recipe drawer says what it is for', async () => {
    pathnameMock.current = '/menu-management/recipes'
    render(<MenuRecipesPage />)

    fireEvent.click((await within(pageHeader()).findAllByRole('button', { name: 'New Recipe' }))[0])
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleDescription('Create a reusable prep recipe from ingredients')
  })
})
