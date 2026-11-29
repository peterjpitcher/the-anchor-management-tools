// The till's copy of /api/foh/customers/search: the same handler, as the shared FOH login (src/lib/till/foh-route.ts).
import { GET as fohGET } from '@/app/api/foh/customers/search/route'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = tillFoh(fohGET)
