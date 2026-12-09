import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { allowAttempt, lookAtAccess } from '@/lib/github/access';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/github/access?repo=owner/name - where one repository stands for the person's own GitHub, for the card a Brick shows
 * when GitHub said no (mock approved 7 Dec 2026): `state` is in, key (a key for just this repository is saved), waiting (the person's
 * request waits for the owners), not_let_in, read_only or unknown; with the GitHub pages the card opens (letInUrl, keyPageUrl, shareUrl),
 * and `keyId` (a hash naming the saved key, for Remove). What GitHub said is kept 10 seconds per person and repository.
 * Read as the person (their sign-in) and as Universe's App (whether it is let in, and the person's waiting requests). 404 without a
 * GitHub connection, a repository that is not one, or an account GitHub does not know. 429 past 30 looks a minute (the card asks about
 * every 5 seconds while the person is on GitHub, and when they come back).
 */
const LOOKS_A_MINUTE = 30;

export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'looking at GitHub access', async (user, respond) => {
    if (!allowAttempt('access', user.id, LOOKS_A_MINUTE)) return respond({ error: 'Too many looks. Wait a minute', code: 'too_many_tries' }, 429);
    const look = await lookAtAccess(user.id, new URL(request.url).searchParams.get('repo'));
    if (!look) return respond({ error: NOT_FOUND }, 404);
    return respond(look);
  });
}
