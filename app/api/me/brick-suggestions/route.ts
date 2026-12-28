import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { forgetMySuggestion, mySuggestions, sendSuggestion, suggestionStatus, takeBackSuggestion } from '@/lib/brick-suggestions';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, POST, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/** GET /api/me/brick-suggestions - "What I helped with": the caller's own remembered suggestions. */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  try {
    return respond(request, { suggestions: await mySuggestions(user.uuid) });
  } catch {
    console.error('[Suggestions] list_failed');
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

const token = z.string().min(20).max(4000);
const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), token }).strict(),
  z.object({ action: z.literal('send'), token, title: z.string().max(400), change: z.string().max(1200), words: z.string().max(1200).optional(), mine: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('take_back'), token }).strict(),
  z.object({ action: z.literal('forget'), id: z.string().uuid() }).strict(),
]);

/**
 * POST /api/me/brick-suggestions { action, ... } - what a chat does with a suggestion: read what became of it, send it (the text the person
 * sees), take it back, or take the "remember this as mine" tick back. No sign-in needed to send or take back (the sealed token is the
 * proof); being remembered needs the signed-in person the Brick drafted it with.
 */
export async function POST(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return respond(request, { error: 'Invalid body' }, 400);
  const data = body.data;
  try {
    const user = await getSessionUser(request);
    if (data.action === 'status') return respond(request, await suggestionStatus(data.token, user?.uuid ?? null));
    if (data.action === 'send') return respond(request, await sendSuggestion(data, user?.uuid ?? null));
    if (data.action === 'take_back') return respond(request, await takeBackSuggestion(data.token));
    if (!user) return respond(request, { error: 'Unauthorized' }, 401);
    return respond(request, { forgotten: await forgetMySuggestion(data.id, user.uuid) });
  } catch (error) {
    console.error('[Suggestions] failed:', error instanceof Error ? error.name : 'unknown');
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
