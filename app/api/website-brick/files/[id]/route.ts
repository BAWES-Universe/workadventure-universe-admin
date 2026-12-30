import { NextRequest, NextResponse } from 'next/server';
import { requireServiceToken } from '@/lib/service-tokens';
import { WebsiteError } from '@/lib/website-brick';
import { visitorFileBytes } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/** GET /api/website-brick/files/:id - a visitor's file, for the bot server to read or to put in the team's chat. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await params;
  try {
    const file = await visitorFileBytes(id);
    return new NextResponse(new Uint8Array(file.bytes), { headers: { 'Content-Type': file.type, 'X-File-Name': encodeURIComponent(file.name), 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof WebsiteError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('[WebsiteBrick] Could not read a visitor file:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Not available' }, { status: 503 });
  }
}
