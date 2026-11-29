// The till's copy of /api/foh/sunday-preorder/menu: the same handler, as the shared FOH login (src/lib/till/foh-route.ts).
import { GET as fohGET } from '@/app/api/foh/sunday-preorder/menu/route'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = tillFoh(fohGET)
