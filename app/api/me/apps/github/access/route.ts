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
 * when GitHub said no (mock approved 7 Dec 2026). `state` is one of:
 *  - in: Universe is let in and the person may change it;
 *  - key: a key for just this repository is saved (a Brick's next try runs with it, whatever the sign-in may do);
 *  - key_unreadable: a key is saved but Universe can no longer read it (save a new one, or Remove it with `keyId`);
 *  - waiting: the person's own request waits for the owners;
 *  - not_let_in, read_only (they may only read it), or unknown (GitHub could not be asked).
 * With the GitHub pages the card opens (letInUrl, keyPageUrl, shareUrl; null when GitHub could not say whose account it is), and
 * `keyId` (a hash naming the saved key, for Remove). Whether Universe is let in and what the person may do are read with the person's
 * own sign-in; Universe's App is asked only for the person's own waiting requests. What GitHub said is kept 10 seconds per person,
 * sign-in and repository. 404 without a GitHub connection, a repository that is not one, or an account GitHub does not know (unless a
 * key is saved for it). 429 past 30 looks a minute (the card asks about every 5 seconds while the person is on GitHub, and when they
 * come back).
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
