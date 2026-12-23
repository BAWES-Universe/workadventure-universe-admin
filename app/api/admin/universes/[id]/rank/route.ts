import { NextRequest, NextResponse } from 'next/server';
import { getViewer, unauthorizedResponse } from '@/lib/access-scope';
import { rankThisWeek } from '@/lib/universe-rank';

// GET /api/admin/universes/[id]/rank - where a public universe stands this week, by visits, among public universes.
// `{ rank: null }` for a private universe or one nobody visited in the last 7 days. Counts only, never who visited.
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const viewer = await getViewer(request);
    if (!viewer) return unauthorizedResponse();
    return NextResponse.json({ rank: await rankThisWeek({ id: (await params).id }) });
  } catch (error) {
    console.error('Error fetching universe rank:', error);
    return NextResponse.json({ error: 'Failed to fetch rank' }, { status: 500 });
  }
}
