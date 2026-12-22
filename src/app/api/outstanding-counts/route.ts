import { NextResponse } from 'next/server'
import { getOutstandingCountsForSignedInUser } from '@/actions/get-outstanding-counts'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export async function GET() {
  try {
    // One session check per poll: the counts loader does it and answers null when signed out.
    const counts = await getOutstandingCountsForSignedInUser()
    if (!counts) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    return NextResponse.json({ success: true, data: counts })
  } catch (error) {
    console.error('Error fetching outstanding counts:', error)
    return NextResponse.json({ success: false, error: 'Failed to fetch outstanding counts' }, { status: 500 })
  }
}
