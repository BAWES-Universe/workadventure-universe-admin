import * as Sentry from '@sentry/nextjs';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { meOriginAllowed, meRespond } from '@/lib/me-route';

/** What the /api/me/shared-facts routes share: the game's session, a signed-in person (not a guest), answers never cached. */

export const factsResponse = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, POST, PATCH, DELETE, OPTIONS');

export const factsOptions = (request: NextRequest) => factsResponse(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);

export async function factsOwner(request: NextRequest): Promise<{ response: NextResponse; userId?: undefined } | { response?: undefined; userId: string }> {
  if (!meOriginAllowed(request)) return { response: factsResponse(request, { error: 'Origin not allowed' }, 403) };
  const session = await getSessionUser(request);
  if (!session) return { response: factsResponse(request, { error: 'Unauthorized' }, 401) };
  const account = await prisma.user.findUnique({ where: { id: session.id }, select: { isGuest: true } });
  if (!account || account.isGuest) return { response: factsResponse(request, { error: 'Sign in to have a Brick' }, 403) };
  return { userId: session.id };
}

/** The words of a fact are never logged: only what kind of failure it was. */
export function factsFailed(request: NextRequest, error: unknown): NextResponse {
  Sentry.captureException(error, { tags: { area: 'shared-facts' } });
  console.error('[SharedFacts] Request failed:', error instanceof Error ? error.name : 'unknown');
  return factsResponse(request, { error: 'Internal server error' }, 500);
}
