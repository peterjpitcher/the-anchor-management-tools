// The till's copy of /api/foh/bookings: the same handler, as the shared FOH login (src/lib/till/foh-route.ts).
import { POST as fohPOST } from '@/app/api/foh/bookings/route'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const POST = tillFoh(fohPOST)
