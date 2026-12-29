import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { findPlaces } from '@/lib/brick-places';

export const runtime = 'nodejs';

/**
 * GET /api/bots/:id/places?userId=...&signedIn=true&q=...
 * GET /api/bots/:id/places?userId=...&signedIn=true&roomUrl=...
 *   { places }  rooms this person may enter, for their Brick to show as a card: those matching `q`, or the one at
 *   `roomUrl` (empty when they may not enter it). `userId` is their game uuid or email. `signedIn=true` says the game
 *   checked that they signed in; without it they are answered as a guest.
 *
 * Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const places = await findPlaces(id, userId, {
      query: request.nextUrl.searchParams.get('q')?.slice(0, 200) ?? undefined,
      roomUrl: request.nextUrl.searchParams.get('roomUrl') ?? undefined,
      signedIn: request.nextUrl.searchParams.get('signedIn') === 'true',
    });
    return places ? NextResponse.json({ places }) : NextResponse.json({ error: 'Brick not found' }, { status: 404 });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Unauthorized')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error);
    console.error('Error in /api/bots/[id]/places:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
