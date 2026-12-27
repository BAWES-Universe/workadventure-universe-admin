import { NextRequest, NextResponse } from 'next/server';
import { adapterIsOn } from '@/lib/app-adapter';
import { logoResult } from '@/lib/provider-apps/logo';

export const runtime = 'nodejs';

type Params = { params: Promise<{ key: string }> };

const answer = (status: number) => new NextResponse(null, { status, headers: { 'Cache-Control': status === 404 ? 'public, max-age=300' : 'no-store' } });

/**
 * GET /api/me/apps/logo/:key - an App's logo, from Orbit's own address so the game never names or reaches the provider. Public on purpose: it
 * is a picture in an image tag, which cannot carry a sign-in, and it is the same logo for everyone. Only a listed App's own logo, only a
 * picture, only a small one; anything else is a plain 404 (the game then shows the App's first letter).
 */
export async function GET(_request: NextRequest, { params }: Params) {
  if (!adapterIsOn()) return answer(404);
  const { key } = await params;
  const { logo, transient } = await logoResult(key);
  // The provider could not answer just now: not a 404 that browsers and caches would keep, so the logo comes the next time it is asked for
  if (!logo) return answer(transient ? 503 : 404);
  return new NextResponse(Buffer.from(logo.bytes), {
    status: 200,
    headers: {
      'Content-Type': logo.contentType,
      'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      'X-Content-Type-Options': 'nosniff',
      // A picture in an image tag, nothing more: no script of a picture file ever runs
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}
