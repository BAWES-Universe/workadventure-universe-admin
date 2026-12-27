import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { adapterIsOn } from '@/lib/app-adapter';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { askForAppByName, myAsks } from '@/lib/provider-apps/asks';
import { ASK_NAME_MAX } from '@/lib/app-demand';

export const runtime = 'nodejs';

const METHODS = 'GET, POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/** GET /api/me/apps/asks - the Apps the person asked for: [{ key, name, readyAt }]. `readyAt` is set once a super admin has set the App up (the game tells the person). */
export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'listing asks', async (user, respond) => {
    if (!adapterIsOn()) return respond({ error: NOT_FOUND }, 404);
    return respond({ asks: await myAsks(user.id) });
  });
}

/**
 * POST /api/me/apps/asks { name } - the person asks for an App by a name they typed (1 to 60 characters, trimmed, as lib/app-demand.ts counts a name) that they did not find.
 *  - { asked: true }: counted, apart from the asks for Apps that need a setup. The same person and name again changes nothing.
 *  - { asked: false, key }: the name is an App on the list (cleaned name, any case): open it by `key`. `key` is null for a name that is already
 *    on a list with no App page.
 *  - 400 { error: 'invalid_name' } for no name or one over 60 characters; 400 { error: 'not_a_name' } for text that is not an App name
 *    (a link, an email, a sentence).
 */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'asking for an App by name', async (user, respond) => {
    if (!adapterIsOn()) return respond({ error: NOT_FOUND }, 404);
    const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
    // Measured as the name is counted (lib/app-demand.ts cleanAskName): one limit, so a name is never let in here and then called "not a name"
    const name = typeof body?.name === 'string' ? body.name.normalize('NFKC').replace(/\s+/g, ' ').trim() : '';
    if (!name || name.length > ASK_NAME_MAX) return respond({ error: 'invalid_name', message: `Type the name of the App, up to ${ASK_NAME_MAX} characters.` }, 400);
    const outcome = await askForAppByName(user.id, name);
    if ('error' in outcome) return respond({ error: 'not_a_name', message: 'That doesn’t look like an App name.' }, 400);
    return respond(outcome);
  });
}
