import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { adapterIsOn } from '@/lib/app-adapter';
import { resolveAppNow } from '@/lib/provider-apps/resolve';
import { connectKindOf, connectReadyMade, connectReadyMadeWithKey, listReadyMadeForPerson } from '@/lib/app-adapter/ready-made';
import { safeReturnUrl } from '@/lib/app-adapter/return-url';
import { connectOwnSignIn } from '@/lib/app-own-sign-in';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'GET, POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/ready-made - the short list for older game clients: the Apps a person can connect with one tap or with nothing (and any they have connected): [{ key, name, connectionId }]. The whole list, searchable, is /api/me/apps/directory, where
 * `connectionId` is their own connection when they have one (it may not be signed in yet: the app's own page says so). 404 while the
 * adapter is off (no COMPOSIO_API_KEY), exactly like a route that does not exist.
 */
export async function GET(request: NextRequest) {
  if (!adapterIsOn()) return appsRoute(request, METHODS, 'listing ready-made apps', async (_user, respond) => respond({ error: NOT_FOUND }, 404));
  return appsRoute(request, METHODS, 'listing ready-made apps', async (user, respond) => respond({ apps: await listReadyMadeForPerson(user.id) }));
}

/**
 * POST /api/me/apps/ready-made { key, returnUrl?, fields? } - connect an App (game #2001). While the adapter is off (no COMPOSIO_API_KEY in
 * Orbit's environment), this answers 404 exactly like a route that does not exist. How it goes depends on the App's `connect`:
 *  - none (needs no sign-in): answers { id } at once, connected, with no redirectUrl (201 the first time, 200 after). Nothing to sign in to.
 *  - signIn: answers { id, redirectUrl }: send the person to `redirectUrl` to sign in on the App's own page. Asked again for an App the person
 *    already has and is signed in to, it answers { id } (no redirectUrl) with 200.
 *  - key: the person's own key goes in `fields` ({ [name]: value }, the names from the App's page). They go straight to the App and are never
 *    kept, logged or sent back. Answers { id }. Without them: 400 { error: 'invalid_fields', fields: [names] }; not accepted: 422 { error: 'key_refused' }.
 *  - setup: 409 { error: 'needs_setup' } (the person can ask for it on the App's page).
 * An App a super admin gave its own sign-in answers { id, redirectUrl } for that page instead, whatever its `connect`, unless the person
 * already connected it the ready-made way (lib/app-own-sign-in.ts).
 * An App that changed how it connects while its key was being sent (a read of the list of Apps saved in between): 409 needs_setup if it needs a
 * setup now, else 409 { error: 'app_changed' } (read the App's page again; nothing was sent). 404 only for an App that is gone.
 */
export async function POST(request: NextRequest) {
  if (!adapterIsOn()) return appsRoute(request, METHODS, 'connecting a ready-made app', async (_user, respond) => respond({ error: NOT_FOUND }, 404));
  return appsRoute(request, METHODS, 'connecting a ready-made app', async (user, respond) => {
    const body = (await request.json().catch(() => null)) as { key?: unknown; returnUrl?: unknown; fields?: unknown } | null;
    if (!body || typeof body.key !== 'string' || !body.key) return respond({ error: 'Invalid input data' }, 400);
    // The App's own sign-in, when a super admin chose it. A key being sent is the answer to the ready-made form, and goes that way
    if (body.fields === undefined) {
      const own = await connectOwnSignIn(request, user.id, body.key, safeReturnUrl(request, body.returnUrl));
      if (own && 'failed' in own) return respond({ error: own.failed }, own.status);
      if (own) return respond({ id: own.id, ...(own.redirectUrl ? { redirectUrl: own.redirectUrl } : {}) }, own.created ? 201 : 200);
    }
    const kind = await connectKindOf(body.key);
    if (!kind) return respond({ error: NOT_FOUND }, 404);
    if (kind === 'setup') return respond({ error: 'needs_setup', message: 'This App needs a one-time setup first. You can ask for it.' }, 409);
    if (kind === 'key') {
      const outcome = await connectReadyMadeWithKey(user.id, body.key, body.fields);
      switch (outcome.status) {
        case 'done':
          return respond({ id: outcome.id }, outcome.created ? 201 : 200);
        case 'invalid':
          return respond({ error: 'invalid_fields', message: 'Fill in everything this App asks for.', fields: outcome.fields }, 400);
        case 'refused':
          return respond({ error: 'key_refused', message: 'The App did not accept that. Check it and try again.' }, 422);
        case 'unavailable':
          return respond({ error: 'unavailable', message: 'Could not reach the App right now. Try again in a moment.' }, 503);
        case 'wrong_kind': {
          // It stopped being a key App after the check above: said by what it is now, read from the database (it still exists), never "not found"
          const now = await resolveAppNow(body.key);
          if (!now?.enabled) return respond({ error: NOT_FOUND }, 404);
          if (now.connect === 'setup') return respond({ error: 'needs_setup', message: 'This App needs a one-time setup first. You can ask for it.' }, 409);
          return respond({ error: 'app_changed', message: 'This App changed how it connects. Reload and try again.' }, 409);
        }
        default:
          return respond({ error: NOT_FOUND }, 404);
      }
    }
    const made = await connectReadyMade(user.id, body.key, safeReturnUrl(request, body.returnUrl));
    if (!made) return respond({ error: NOT_FOUND }, 404);
    // It came to need a one-time setup after the check above: answered as one that needs it then
    if ('needsSetup' in made) return respond({ error: 'needs_setup', message: 'This App needs a one-time setup first. You can ask for it.' }, 409);
    return respond({ id: made.id, ...(made.redirectUrl ? { redirectUrl: made.redirectUrl } : {}) }, made.created ? 201 : 200);
  });
}
