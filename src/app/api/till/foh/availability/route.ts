// The till's copy of /api/foh/availability: the same handler, as the shared FOH login (src/lib/till/foh-route.ts).
import { GET as fohGET } from '@/app/api/foh/availability/route'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = tillFoh(fohGET)
