// The till's copy of /api/foh/bookings/[id]/outcome: the same handler, as the shared FOH login (src/lib/till/foh-route.ts).
import { POST as fohPOST } from '@/app/api/foh/bookings/[id]/outcome/route'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const POST = tillFoh(fohPOST)
