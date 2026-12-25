import { NextRequest } from 'next/server';
import { POST as accept } from '@/app/api/memberships/invitations/[id]/accept/route';
import { POST as reject } from '@/app/api/memberships/invitations/[id]/reject/route';
import { meOriginAllowed, meRespond } from '@/lib/me-route';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'POST, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * POST /api/me/invitations/[id] { accept: boolean } - your answer to an invitation, from the game. The same steps and the
 * same checks as Orbit's own Accept and Decline, which it calls.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const body = (await request.json().catch(() => null)) as { accept?: unknown } | null;
  if (typeof body?.accept !== 'boolean') return respond(request, { error: 'accept is required' }, 400);
  const answer = await (body.accept ? accept : reject)(request, context);
  if (!answer.ok) return respond(request, await answer.json(), answer.status);
  return respond(request, { accepted: body.accept });
}
