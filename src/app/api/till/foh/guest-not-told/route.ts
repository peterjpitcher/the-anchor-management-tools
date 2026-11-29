// The till's copy of /api/foh/guest-not-told: the same handler, as the shared FOH login (src/lib/till/foh-route.ts).
import { GET as fohGET, POST as fohPOST } from '@/app/api/foh/guest-not-told/route'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = tillFoh(fohGET)
export const POST = tillFoh(fohPOST)
