// The till's copy of /api/foh/bookings/[id]/time: the same handler, as the shared FOH login (src/lib/till/foh-route.ts).
import { PATCH as fohPATCH } from '@/app/api/foh/bookings/[id]/time/route'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const PATCH = tillFoh(fohPATCH)
