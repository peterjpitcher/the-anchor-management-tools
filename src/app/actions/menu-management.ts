'use server';

import { createClient } from '@/lib/supabase/server'; // Needed for user auth
import { checkUserPermission } from '@/app/actions/rbac';
import { logAuditEvent } from '@/app/actions/audit';
import { revalidatePath } from 'next/cache';
import { z } from 'zod'; // Keep for parsing form data outside of specific schemas
import {
  MenuService,
  IngredientSchema, CreateIngredientInput, UpdateIngredientInput, RecordIngredientPriceInput,
  RecipeSchema, CreateRecipeInput, UpdateRecipeInput,
  DishSchema, CreateDishInput, UpdateDishInput,
} from '@/services/menu';
import { getErrorMessage } from '@/lib/errors';
import { getCurrentUser } from '@/lib/supabase/current-user';

/** Who made the change, for every audit entry below. getCurrentUser is shared per render. */
async function auditActor(): Promise<{ user_id?: string; user_email?: string }> {
  const { user } = await getCurrentUser();
  if (!user) return {};
  return { user_id: user.id, ...(user.email ? { user_email: user.email } : {}) };
}

const TargetBooleanSchema = z.boolean();

/**
 * Lists every menu ingredient with its latest prices. By default each ingredient also lists the
 * dishes it is used in (`dishes`). Pass `{ includeUsage: false }` to skip those reads when only the
 * ingredient fields are needed; `dishes` is then an empty list. Read-only.
 */
export async function listMenuIngredients(options?: { includeUsage?: boolean }) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'view');
    if (!hasPermission) {
      return { error: 'You do not have permission to view menu ingredients' };
    }
    const { data } = await MenuService.listIngredients(
      options?.includeUsage === false ? { includeUsage: false } : undefined
    );
    return { data };
  } catch (error: unknown) {
    console.error('listMenuIngredients unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getMenuIngredientPrices(ingredientId: string) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'view');
    if (!hasPermission) {
      return { error: 'You do not have permission to view ingredient prices' };
    }
    const { data } = await MenuService.getIngredientPrices(ingredientId);
    return { data };
  } catch (error: unknown) {
    console.error('getMenuIngredientPrices unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function createMenuIngredient(input: CreateIngredientInput) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu ingredients' };
    }

    const payload = IngredientSchema.parse(input);
    const ingredient = await MenuService.createIngredient(payload);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'create',
      resource_type: 'menu_ingredient',
      resource_id: ingredient.id,
      operation_status: 'success',
      additional_info: {
        name: ingredient.name,
        pack_cost: payload.pack_cost,
      },
    });

    revalidatePath('/menu-management/ingredients');
    return { success: true, data: ingredient };
  } catch (error: unknown) {
    console.error('createMenuIngredient unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function updateMenuIngredient(id: string, input: UpdateIngredientInput) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu ingredients' };
    }

    const payload = IngredientSchema.partial().parse(input);
    const ingredient = await MenuService.updateIngredient(id, payload);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_ingredient',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        name: ingredient.name,
        updates: payload,
      },
    });

    revalidatePath('/menu-management/ingredients');
    return { success: true, data: ingredient };
  } catch (error: unknown) {
    console.error('updateMenuIngredient unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function recordMenuIngredientPrice(input: RecordIngredientPriceInput) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu ingredients' };
    }

    await MenuService.recordIngredientPrice(input);

    // DEFECT-008 fix: add missing audit log for price recording.
    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'create',
      resource_type: 'menu_ingredient_price',
      resource_id: input.ingredient_id,
      operation_status: 'success',
      additional_info: { pack_cost: input.pack_cost },
    });

    // DEFECT-010 fix: was revalidating a non-existent per-ingredient path; now correctly
    // revalidates the list and dashboard pages that actually display price data.
    revalidatePath('/menu-management/ingredients');
    revalidatePath('/menu-management');
    return { success: true };
  } catch (error: unknown) {
    console.error('recordMenuIngredientPrice unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function deleteMenuIngredient(id: string) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu ingredients' };
    }

    await MenuService.deleteIngredient(id);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'delete',
      resource_type: 'menu_ingredient',
      resource_id: id,
      operation_status: 'success',
    });

    revalidatePath('/menu-management/ingredients');
    return { success: true };
  } catch (error: unknown) {
    console.error('deleteMenuIngredient unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function listMenuRecipes(options?: { includeIngredients?: boolean; includeAssignments?: boolean; }) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'view');
    if (!hasPermission) {
      return { error: 'You do not have permission to view menu recipes' };
    }
    const { data } = await MenuService.listRecipes(options);
    return { data };
  } catch (error: unknown) {
    console.error('listMenuRecipes unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getMenuRecipeDetail(id: string) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'view');
    if (!hasPermission) {
      return { error: 'You do not have permission to view menu recipes' };
    }
    const { recipe, ingredients, usage } = await MenuService.getRecipeDetail(id);
    return { data: { recipe, ingredients, usage } };
  } catch (error: unknown) {
    console.error('getMenuRecipeDetail unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function createMenuRecipe(input: CreateRecipeInput) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu recipes' };
    }

    const payload = RecipeSchema.parse(input);
    const recipe = await MenuService.createRecipe(payload);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'create',
      resource_type: 'menu_recipe',
      resource_id: recipe.id,
      operation_status: 'success',
      additional_info: {
        name: recipe.name,
      },
    });

    revalidatePath('/menu-management/recipes');
    return { success: true, data: recipe };
  } catch (error: unknown) {
    console.error('createMenuRecipe unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function updateMenuRecipe(id: string, input: UpdateRecipeInput) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu recipes' };
    }

    // DEFECT-014 fix: use .partial() so callers can send partial updates (e.g. { is_active: false })
    // without requiring all other fields to be present.
    const payload = RecipeSchema.partial().parse(input);
    const recipe = await MenuService.updateRecipe(id, payload);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_recipe',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        name: recipe.name,
      },
    });

    // DEFECT-010 fix: was revalidating a non-existent per-recipe path; now correctly
    // revalidates the list and dashboard pages that display recipe data.
    revalidatePath('/menu-management/recipes');
    revalidatePath('/menu-management');
    return { success: true, data: recipe };
  } catch (error: unknown) {
    console.error('updateMenuRecipe unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function deleteMenuRecipe(id: string) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu recipes' };
    }

    await MenuService.deleteRecipe(id);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'delete',
      resource_type: 'menu_recipe',
      resource_id: id,
      operation_status: 'success',
    });

    revalidatePath('/menu-management/recipes');
    return { success: true };
  } catch (error: unknown) {
    console.error('deleteMenuRecipe unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function listMenuDishes(menuCode?: string) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'view');
    if (!hasPermission) {
      return { error: 'You do not have permission to view menu dishes' };
    }
    const { data, target_gp_pct } = await MenuService.listDishes(menuCode);
    return { data, target_gp_pct };
  } catch (error: unknown) {
    console.error('listMenuDishes unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getMenuDishDetail(dishId: string) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'view');
    if (!hasPermission) {
      return { error: 'You do not have permission to view menu dishes' };
    }
    const { dish, ingredients, recipes, assignments } = await MenuService.getDishDetail(dishId);
    return { data: { dish, ingredients, recipes, assignments } };
  } catch (error: unknown) {
    console.error('getMenuDishDetail unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function createMenuDish(input: CreateDishInput) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu dishes' };
    }

    const payload = DishSchema.parse(input);
    const dish = await MenuService.createDish(payload);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'create',
      resource_type: 'menu_dish',
      resource_id: dish.id,
      operation_status: 'success',
      additional_info: {
        name: dish.name,
        selling_price: dish.selling_price,
      },
    });

    revalidatePath('/menu-management/dishes');
    revalidatePath('/menu-management');
    return { success: true, data: dish };
  } catch (error: unknown) {
    console.error('createMenuDish unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function updateMenuDish(id: string, input: UpdateDishInput) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu dishes' };
    }

    const payload = DishSchema.partial().parse(input);
    const dish = await MenuService.updateDish(id, payload);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_dish',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        name: dish.name,
        selling_price: dish.selling_price,
      },
    });

    revalidatePath('/menu-management/dishes');
    revalidatePath(`/menu-management/dishes/${id}`);
    revalidatePath('/menu-management');
    return { success: true, data: dish };
  } catch (error: unknown) {
    console.error('updateMenuDish unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function deleteMenuDish(id: string) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu dishes' };
    }

    await MenuService.deleteDish(id);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'delete',
      resource_type: 'menu_dish',
      resource_id: id,
      operation_status: 'success',
    });

    revalidatePath('/menu-management/dishes');
    revalidatePath('/menu-management');
    return { success: true };
  } catch (error: unknown) {
    console.error('deleteMenuDish unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function listMenusWithCategories() {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'view');
    if (!hasPermission) {
      return { error: 'You do not have permission to view menus' };
    }
    const { data } = await MenuService.listMenusWithCategories();
    return { data };
  } catch (error: unknown) {
    console.error('listMenusWithCategories unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

// Field-level actions --------------------------------------------------------------------------------------------
// These bypass the replace-all transaction RPCs and update single columns directly.
// Critical for inline editing safety — sending partial data through updateMenuDish/updateMenuIngredient
// would wipe all child records (ingredients, recipes, assignments).

const FieldPriceSchema = z.number().nonnegative();
const IngredientDietaryFlagSchema = z.enum(['vegetarian', 'vegan', 'gluten_free', 'halal']);

export async function updateIngredientPackCost(id: string, packCost: number) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu ingredients' };
    }

    const validatedPrice = FieldPriceSchema.parse(packCost);
    const { previousValue } = await MenuService.updateIngredientPackCost(id, validatedPrice);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_ingredient',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        field: 'pack_cost',
        previous_value: previousValue,
        new_value: validatedPrice,
      },
    });

    return { success: true };
  } catch (error: unknown) {
    console.error('updateIngredientPackCost unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function toggleIngredientActive(id: string, isActive: boolean) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu ingredients' };
    }

    const { previousValue, newValue } = await MenuService.toggleIngredientActive(id, TargetBooleanSchema.parse(isActive));

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_ingredient',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        field: 'is_active',
        previous_value: previousValue,
        new_value: newValue,
      },
    });

    return { success: true, data: { is_active: newValue } };
  } catch (error: unknown) {
    console.error('toggleIngredientActive unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function toggleIngredientDietaryFlag(id: string, flag: string, enabled: boolean) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu ingredients' };
    }

    const validatedFlag = IngredientDietaryFlagSchema.parse(flag);
    const { previousValue, newValue, dietaryFlags } = await MenuService.toggleIngredientDietaryFlag(
      id,
      validatedFlag,
      TargetBooleanSchema.parse(enabled)
    );

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_ingredient',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        field: 'dietary_flags',
        flag: validatedFlag,
        previous_value: previousValue,
        new_value: newValue,
      },
    });

    return { success: true, data: { dietary_flags: dietaryFlags } };
  } catch (error: unknown) {
    console.error('toggleIngredientDietaryFlag unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function updateDishPrice(id: string, sellingPrice: number) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu dishes' };
    }

    const validatedPrice = FieldPriceSchema.parse(sellingPrice);
    const { previousValue } = await MenuService.updateDishPrice(id, validatedPrice);

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_dish',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        field: 'selling_price',
        previous_value: previousValue,
        new_value: validatedPrice,
      },
    });

    revalidatePath('/menu-management/dishes');
    revalidatePath('/menu-management');
    return { success: true };
  } catch (error: unknown) {
    console.error('updateDishPrice unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function verifyDishAllergens(id: string) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return { error: 'Authentication required' };
    }

    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage dishes' };
    }

    const { createAdminClient } = await import('@/lib/supabase/admin');
    const admin = createAdminClient();
    const { error } = await admin
      .from('menu_dishes')
      .update({
        allergen_verified: true,
        allergen_verified_at: new Date().toISOString(),
      })
      .eq('id', id);

    if (error) throw error;

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_dish',
      resource_id: id,
      operation_status: 'success',
      user_id: user.id,
      additional_info: {
        field: 'allergen_verified',
        new_value: true,
        verified_by: user.email,
      },
    });

    revalidatePath('/menu-management/dishes');
    revalidatePath('/menu-management');
    return { success: true };
  } catch (error: unknown) {
    console.error('verifyDishAllergens error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function toggleDishActive(id: string, isActive: boolean) {
  try {
    const hasPermission = await checkUserPermission('menu_management', 'manage');
    if (!hasPermission) {
      return { error: 'You do not have permission to manage menu dishes' };
    }

    const { previousValue, newValue } = await MenuService.toggleDishActive(id, TargetBooleanSchema.parse(isActive));

    await logAuditEvent({
      ...(await auditActor()),
      operation_type: 'update',
      resource_type: 'menu_dish',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        field: 'is_active',
        previous_value: previousValue,
        new_value: newValue,
      },
    });

    revalidatePath('/menu-management/dishes');
    revalidatePath('/menu-management');
    return { success: true };
  } catch (error: unknown) {
    console.error('toggleDishActive unexpected error:', error);
    return { error: getErrorMessage(error) };
  }
}
