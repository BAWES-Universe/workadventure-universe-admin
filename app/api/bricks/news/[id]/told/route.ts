import { NextRequest, NextResponse } from 'next/server';
import { requireServiceToken } from '@/lib/service-tokens';
import { newsTold } from '@/lib/discover-news';
import { itemsFailed } from '@/lib/brick-item-api';

export const runtime = 'nodejs';

/** POST /api/bricks/news/:id/told. The news went out. Auth: service token only. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    if (!(await newsTold(id))) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return itemsFailed(error, 'Keeping that good news was told');
  }
}
