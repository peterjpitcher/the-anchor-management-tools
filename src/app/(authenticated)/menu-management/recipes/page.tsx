'use client';

import { useEffect, useState, useMemo, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { PageLayout } from '@/ds';
import { Card } from '@/ds';
import { Button } from '@/ds';
import { DataTable, type Column } from '@/ds';
import { Badge } from '@/ds';
import { TablePagination } from '@/ds';
import { Empty } from '@/ds';
import { ConfirmDialog } from '@/ds';
import { toast } from '@/ds';
import { LinkButton } from '@/ds';
import { usePermissions } from '@/contexts/PermissionContext';
import { useTablePipeline } from '../_components/useTablePipeline';
import { MenuTableFilters, type MenuFilterDefinition } from '../_components/MenuTableFilters';
import { MENU_NAV, MENU_TITLE } from '../_shared/nav';
import { menuActiveLabel, menuActiveTone } from '../_shared/status-ui';
import { StatusToggleCell } from '../_components/StatusToggleCell';
import { RecipeExpandedRow, type RecipeListItem } from './_components/RecipeExpandedRow';
import { RecipeDrawer } from './_components/RecipeDrawer';
import type { IngredientOption } from './_components/RecipeIngredientRow';
import { updateMenuRecipe, listMenuRecipes, deleteMenuRecipe, listMenuIngredients } from '@/app/actions/menu-management';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface IngredientSummary {
  id: string;
  name: string;
  default_unit: string;
  latest_unit_cost?: number | null;
  is_active?: boolean;
}

function mapApiRecipe(raw: Record<string, unknown>): RecipeListItem {
  const rawIngredients = (raw.ingredients ?? []) as Record<string, unknown>[];
  const rawUsage = (raw.usage ?? []) as Record<string, unknown>[];
  return {
    id: raw.id as string,
    name: raw.name as string,
    description: raw.description as string | null | undefined,
    instructions: raw.instructions as string | null | undefined,
    yield_quantity: Number(raw.yield_quantity ?? 1),
    yield_unit: (raw.yield_unit as string) || 'portion',
    portion_cost: Number(raw.portion_cost ?? 0),
    allergen_flags: (raw.allergen_flags as string[]) || [],
    dietary_flags: (raw.dietary_flags as string[]) || [],
    notes: raw.notes as string | null | undefined,
    is_active: (raw.is_active as boolean) ?? true,
    ingredients: rawIngredients.map((row) => ({
      ingredient_id: row.ingredient_id as string,
      ingredient_name: row.ingredient_name as string,
      quantity: Number(row.quantity ?? 0),
      unit: row.unit as string | null | undefined,
      yield_pct: row.yield_pct as number | null | undefined,
      wastage_pct: row.wastage_pct as number | null | undefined,
      cost_override: row.cost_override as number | null | undefined,
      notes: row.notes as string | null | undefined,
      latest_unit_cost: row.latest_unit_cost != null ? Number(row.latest_unit_cost) : null,
      default_unit: (row.default_unit as string) ?? null,
      dietary_flags: (row.dietary_flags as string[]) || [],
      allergens: (row.allergens as string[]) || [],
    })),
    usage: rawUsage.map((usageRow) => ({
      dish_id: usageRow.dish_id as string,
      dish_name: usageRow.dish_name as string,
      quantity: Number(usageRow.quantity ?? 0),
      dish_gp_pct: (usageRow.dish_gp_pct as number | null) ?? null,
      dish_selling_price: Number(usageRow.dish_selling_price ?? 0),
      dish_is_active: (usageRow.dish_is_active as boolean) ?? false,
      assignments: ((usageRow.assignments ?? []) as Record<string, unknown>[]).map((a) => ({
        menu_code: a.menu_code as string,
        menu_name: a.menu_name as string,
        category_code: a.category_code as string,
        category_name: a.category_name as string,
        sort_order: (a.sort_order as number) ?? 0,
        is_special: (a.is_special as boolean) ?? false,
        is_default_side: (a.is_default_side as boolean) ?? false,
      })),
    })),
  };
}

// ---------------------------------------------------------------------------
// Sorting
// ---------------------------------------------------------------------------

type RecipeRow = Record<string, unknown>;

function asRecipe(row: RecipeRow): RecipeListItem {
  return row as unknown as RecipeListItem;
}

function getRecipeRowKey(row: RecipeRow): string {
  return asRecipe(row).id;
}

/**
 * Column sorts the pipeline applies to the whole filtered list before it is cut into pages (the
 * table is sorted under control, so a header click never sorts just the 25 rows on screen). Name
 * and cost compare their own field; the counts and the status need their own rule.
 */
const RECIPE_SORT_FNS: Record<string, (a: RecipeRow, b: RecipeRow) => number> = {
  portion_cost: (a, b) => asRecipe(a).portion_cost - asRecipe(b).portion_cost,
  ingredients_count: (a, b) => asRecipe(a).ingredients.length - asRecipe(b).ingredients.length,
  usage_count: (a, b) => asRecipe(a).usage.length - asRecipe(b).usage.length,
  // Active recipes first.
  status: (a, b) => {
    const activeA = asRecipe(a).is_active;
    const activeB = asRecipe(b).is_active;
    return activeA === activeB ? 0 : activeA ? -1 : 1;
  },
};

// ---------------------------------------------------------------------------
// Filter definitions
// ---------------------------------------------------------------------------

const STATUS_OPTIONS = [
  { value: 'active', label: 'Active' },
  { value: 'inactive', label: 'Inactive' },
];

const USAGE_OPTIONS = [
  { value: 'used', label: 'Used in dishes' },
  { value: 'unused', label: 'Not used in dishes' },
];

const filterDefinitions: MenuFilterDefinition[] = [
  { id: 'status', label: 'Status', type: 'select', options: STATUS_OPTIONS },
  { id: 'usage', label: 'Used in dishes', type: 'select', options: USAGE_OPTIONS },
];

function recipeFilterFn(item: Record<string, unknown>, filters: Record<string, unknown>): boolean {
  const recipe = item as unknown as RecipeListItem;

  if (filters.status) {
    const wantActive = filters.status === 'active';
    if (recipe.is_active !== wantActive) return false;
  }

  if (filters.usage) {
    if (filters.usage === 'used' && recipe.usage.length === 0) return false;
    if (filters.usage === 'unused' && recipe.usage.length > 0) return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// Page Component
// ---------------------------------------------------------------------------

export default function MenuRecipesPage(): React.ReactElement {
  const router = useRouter();
  const { hasPermission, loading: permissionsLoading } = usePermissions();

  // Data
  const [recipes, setRecipes] = useState<RecipeListItem[]>([]);
  const [ingredients, setIngredients] = useState<IngredientSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingRecipe, setEditingRecipe] = useState<RecipeListItem | null>(null);

  // Delete state
  const [recipeToDelete, setRecipeToDelete] = useState<RecipeListItem | null>(null);

  const canManage = hasPermission('menu_management', 'manage');

  // ---- Data loading ----

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      // The recipe pickers need only the ingredient fields, not which dishes use each one.
      const [recipeResult, ingredientResponse] = await Promise.all([
        listMenuRecipes({ includeIngredients: true, includeAssignments: true }),
        listMenuIngredients({ includeUsage: false }),
      ]);

      if (ingredientResponse.error) {
        toast.error(`Could not load ingredients: ${ingredientResponse.error}`);
      }

      if (recipeResult.error) {
        throw new Error(recipeResult.error);
      }

      const mappedRecipes = ((recipeResult.data ?? []) as Record<string, unknown>[]).map(mapApiRecipe);
      setRecipes(mappedRecipes);

      const mappedIngredients: IngredientSummary[] = ((ingredientResponse.data ?? []) as unknown as Record<string, unknown>[]).map(
        (ingredient) => ({
          id: ingredient.id as string,
          name: ingredient.name as string,
          default_unit: (ingredient.default_unit as string) || 'portion',
          latest_unit_cost: ingredient.latest_unit_cost != null ? Number(ingredient.latest_unit_cost) : null,
          is_active: (ingredient.is_active as boolean) ?? true,
        })
      );
      setIngredients(mappedIngredients);
      setError(null);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load recipes';
      console.error('loadData error:', err);
      setError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (permissionsLoading) return;
    if (!hasPermission('menu_management', 'view')) {
      router.replace('/unauthorized');
      return;
    }
    void loadData();
  }, [permissionsLoading]);

  // ---- Pipeline ----

  const searchFields = useCallback((item: Record<string, unknown>) => {
    const recipe = item as unknown as RecipeListItem;
    return [recipe.name, recipe.description ?? '', recipe.notes ?? ''];
  }, []);

  const pipeline = useTablePipeline<Record<string, unknown>>({
    data: recipes as unknown as Record<string, unknown>[],
    searchFields,
    defaultSortKey: 'name',
    defaultSortDirection: 'asc',
    itemsPerPage: 25,
    filterFn: recipeFilterFn,
    sortFns: RECIPE_SORT_FNS,
  });

  // ---- Actions ----

  function openCreate() {
    setEditingRecipe(null);
    setDrawerOpen(true);
  }

  function openEdit(recipe: RecipeListItem) {
    setEditingRecipe(recipe);
    setDrawerOpen(true);
  }

  async function handleDelete() {
    if (!recipeToDelete) return;
    try {
      const result = await deleteMenuRecipe(recipeToDelete.id);
      if (result.error) {
        throw new Error(result.error);
      }
      toast.success('Recipe deleted');
      setRecipeToDelete(null);
      await loadData();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to delete recipe';
      toast.error(message);
    }
  }

  // ---- Columns ----

  const columns: Column<Record<string, unknown>>[] = useMemo(
    () => [
      {
        key: 'name',
        header: 'Recipe',
        sortable: true,
        cell: (row) => {
          const recipe = row as unknown as RecipeListItem;
          return (
            <div>
              <div className="font-medium">{recipe.name}</div>
              <div className="text-xs text-text-muted">
                Yield: {recipe.yield_quantity} {recipe.yield_unit}(s)
              </div>
            </div>
          );
        },
      },
      {
        key: 'portion_cost',
        header: 'Cost / portion',
        align: 'right' as const,
        sortable: true,
        cell: (row) => {
          const recipe = row as unknown as RecipeListItem;
          return <span className="font-semibold">£{Number(recipe.portion_cost ?? 0).toFixed(2)}</span>;
        },
      },
      {
        key: 'ingredients_count',
        header: 'Ingredients',
        align: 'center' as const,
        sortable: true,
        cell: (row) => {
          const recipe = row as unknown as RecipeListItem;
          return <Badge tone="neutral">{recipe.ingredients.length}</Badge>;
        },
      },
      {
        key: 'usage_count',
        header: 'Dishes',
        align: 'center' as const,
        sortable: true,
        cell: (row) => {
          const recipe = row as unknown as RecipeListItem;
          return <Badge tone="neutral">{recipe.usage.length}</Badge>;
        },
      },
      {
        key: 'status',
        header: 'Status',
        sortable: true,
        cell: (row) => {
          const recipe = row as unknown as RecipeListItem;
          return canManage ? (
            <StatusToggleCell
              isActive={recipe.is_active}
              entityName={recipe.name}
              onToggle={() => updateMenuRecipe(recipe.id, { is_active: !recipe.is_active })}
              onToggled={() => void loadData()}
            />
          ) : (
            <Badge tone={menuActiveTone(recipe.is_active)}>
              {menuActiveLabel(recipe.is_active)}
            </Badge>
          );
        },
      },
      {
        key: 'actions',
        header: 'Actions',
        align: 'right' as const,
        cell: (row) => {
          const recipe = row as unknown as RecipeListItem;
          return canManage ? (
            <div className="flex items-center justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => openEdit(recipe)}>
                Edit
              </Button>
              <Button variant="danger" size="sm" onClick={() => setRecipeToDelete(recipe)}>
                Delete
              </Button>
            </div>
          ) : null;
        },
      },
    ],
    [canManage, loadData]
  );

  // ---- Header actions ----

  const headerActions = canManage ? (
    <>
      <LinkButton href="/settings/menu-target" variant="secondary" size="sm">
        Menu Target
      </LinkButton>
      <Button variant="primary" size="sm" onClick={openCreate}>New Recipe</Button>
    </>
  ) : undefined;

  // ---- Ingredient options for drawer ----

  const ingredientOptions: IngredientOption[] = useMemo(
    () =>
      ingredients.map((i) => ({
        id: i.id,
        name: i.name,
        default_unit: i.default_unit,
        is_active: i.is_active,
        latest_unit_cost: i.latest_unit_cost,
      })),
    [ingredients]
  );

  // ---- Render ----

  // One set of header props for every state, so the title, tabs and actions never move.
  const layoutProps = {
    title: MENU_TITLE,
    subtitle: 'Recipes: prep built once from ingredients, reused across dishes',
    navItems: MENU_NAV,
    headerActions,
  };

  return (
    <PageLayout
      {...layoutProps}
      loading={loading}
      loadingLabel="Loading recipes"
      error={error}
      onRetry={loadData}
    >
      <MenuTableFilters
        filters={filterDefinitions}
        values={pipeline.filters}
        onChange={pipeline.setFilters}
        searchValue={pipeline.searchQuery}
        onSearchChange={pipeline.setSearchQuery}
        searchPlaceholder="Search recipes..."
        searchLabel="Search recipes"
        onClear={pipeline.clearFilters}
      />

      <Card padding="none">
        {!loading && recipes.length === 0 ? (
          <Empty
            size="sm"
            title="No recipes yet"
            description="Create a recipe to combine ingredients into reusable prep items."
            icon="inbox"
            action={
              canManage ? (
                <Button variant="primary" size="sm" onClick={openCreate}>New Recipe</Button>
              ) : undefined
            }
          />
        ) : (
          <DataTable
            data={pipeline.pageData}
            columns={columns}
            getRowKey={getRecipeRowKey}
            sortKey={pipeline.sortKey || null}
            sortDirection={pipeline.sortDirection}
            onSortChange={pipeline.setSort}
            bordered={false}
            emptyMessage={
              pipeline.searchQuery || Object.keys(pipeline.filters).length > 0
                ? 'No recipes match these filters'
                : 'No recipes yet'
            }
            expandable
            renderExpandedContent={(row) => (
              <RecipeExpandedRow recipe={row as unknown as RecipeListItem} />
            )}
          />
        )}

        {pipeline.totalPages > 1 && (
          <TablePagination
            page={pipeline.currentPage}
            totalPages={pipeline.totalPages}
            onPageChange={pipeline.setCurrentPage}
            pageSize={pipeline.itemsPerPage}
            totalItems={pipeline.totalItems}
          />
        )}
      </Card>

      {/* Recipe drawer (create / edit) */}
      <RecipeDrawer
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          setEditingRecipe(null);
        }}
        recipe={editingRecipe}
        ingredients={ingredientOptions}
        onSaved={() => void loadData()}
      />

      {/* Delete confirmation */}
      <ConfirmDialog
        open={Boolean(recipeToDelete)}
        title="Delete Recipe"
        message={
          recipeToDelete
            ? `This removes ${recipeToDelete.name} from every dish that uses it.`
            : undefined
        }
        confirmLabel="Delete"
        tone="danger"
        onClose={() => setRecipeToDelete(null)}
        onConfirm={handleDelete}
      />
    </PageLayout>
  );
}
