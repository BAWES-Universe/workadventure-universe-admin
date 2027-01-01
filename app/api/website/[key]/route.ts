import { NextRequest, NextResponse } from 'next/server';
import { publicConfig } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/**
 * GET /api/website/:key?site=https://example.com - what the bubble needs, only for a site on the owner's list (item 73).
 * The loader asks from the company's page, so that one origin is granted; every other site gets nothing.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const site = request.nextUrl.searchParams.get('site');
  const headers: Record<string, string> = { Vary: 'Origin', 'Cache-Control': 'no-store' };
  try {
    const config = await publicConfig(key, site);
    if (!config) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
    const origin = request.headers.get('origin');
    if (origin && origin === site) headers['Access-Control-Allow-Origin'] = origin;
    return NextResponse.json(config, { headers });
  } catch (error) {
    console.error('[WebsiteBrick] Could not serve the bubble:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Not available' }, { status: 503, headers });
  }
}
