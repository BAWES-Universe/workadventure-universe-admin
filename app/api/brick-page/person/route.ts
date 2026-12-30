import type { NextRequest } from 'next/server';
import { preflight, reply, signedIn } from '@/lib/brick-page/http';
import { forViewer } from '@/lib/brick-page/read';

export const runtime = 'nodejs';
export const OPTIONS = preflight;

// To hide or show a line from either view, POST {id: brickId, lineId: id, hidden} to /api/brick-page.
export function GET(request: NextRequest) {
  return signedIn(request, async viewer =>
    reply(request, await forViewer(viewer).person(request.nextUrl.searchParams.get('uuid') ?? '')));
}
