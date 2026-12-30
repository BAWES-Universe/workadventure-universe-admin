import { NextResponse, type NextRequest } from 'next/server';
import { recentFileValues } from '@/lib/file-limits';
import { corsHeaders } from '@/lib/cors';

export const dynamic = 'force-dynamic';

// Numbers only, no account credentials. A browser of another origin is let in only when the one CORS rule lists that origin (lib/cors.ts); the
// bot server and uploader read it server to server and need no grant.
const headers = (request: NextRequest) => ({ ...corsHeaders(request, 'GET, OPTIONS'), 'Cache-Control': 'no-store' });

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

// Anonymous numerical configuration for the Game, uploader and bot server, including guest chat.
export async function GET(request: NextRequest) {
  try {
    return NextResponse.json({ values: await recentFileValues() }, { headers: headers(request) });
  } catch {
    return NextResponse.json({ error: 'FILE_LIMITS_UNAVAILABLE' }, { status: 503, headers: headers(request) });
  }
}
