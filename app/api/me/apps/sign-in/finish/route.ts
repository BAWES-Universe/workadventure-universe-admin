import { NextRequest } from 'next/server';
import { z } from 'zod';
import { NOT_FOUND } from '@/lib/app-connections';
import { completeOAuth, parseStateToken } from '@/lib/mcp/oauth-complete';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

const finishSchema = z.object({ state: z.string().min(1).max(8000), code: z.string().min(1).max(4000) }).strict();

/**
 * POST /api/me/apps/sign-in/finish { state, code } - finishes an App's sign-in from the window that started it, with the
 * person's own sign-in: only the person who started this sign-in can finish it. The code is exchanged once. Answers { id } (the connection, or null for a
 * Brick's own App).
 */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'finishing a sign-in', async (user, respond) => {
    const parsed = finishSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Sign in again', code: 'sign_in_expired' }, 400);
    const state = parseStateToken(parsed.data.state);
    if (!state) return respond({ error: 'Sign in again', code: 'sign_in_expired' }, 400);
    // Someone else's sign-in answers like one that does not exist
    if (state.personId !== user.id) return respond({ error: NOT_FOUND }, 404);
    const done = await completeOAuth(state, parsed.data.code);
    if (!done.ok) return respond({ error: 'The sign-in could not be finished', code: done.code }, done.status);
    return respond({ id: state.connectionId ?? null });
  });
}
