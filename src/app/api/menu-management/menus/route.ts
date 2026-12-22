import { NextResponse } from 'next/server';
import { listMenusWithCategories } from '@/app/actions/menu-management';
import { getCurrentUser } from '@/lib/supabase/current-user';

/** A refusal is 401 (signed out) or 403 (no permission), as on the sibling menu-management routes. */
function getStatusCode(result: { error?: string }): number {
  if (!result.error) return 200;
  const msg = result.error.toLowerCase();
  if (msg.includes('permission') || msg.includes('forbidden') || msg.includes('access denied')) return 403;
  return 500;
}

export async function GET() {
  const { user } = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const result = await listMenusWithCategories();
  return NextResponse.json(result, { status: getStatusCode(result) });
}
