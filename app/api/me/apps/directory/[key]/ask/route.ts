import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { adapterIsOn } from '@/lib/app-adapter';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { askForSetup } from '@/lib/provider-apps/asks';
import { isAppKey } from '@/lib/provider-apps/key';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';
type Params = { params: Promise<{ key: string }> };

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * POST /api/me/apps/directory/:key/ask - "Ask for it" on an App that needs a one-time setup: { asked: true }. Asking again is the same ask.
 * An App that needs no setup answers 409 { error: 'no_setup_needed' }. Counted apart from the names asked for that are not on the list.
 */
export async function POST(request: NextRequest, { params }: Params) {
  return appsRoute(request, METHODS, 'asking for an App', async (user, respond) => {
    if (!adapterIsOn()) return respond({ error: NOT_FOUND }, 404);
    const { key } = await params;
    if (!isAppKey(key)) return respond({ error: NOT_FOUND }, 404);
    const outcome = await askForSetup(user.id, key);
    if (outcome.asked) return respond({ asked: true });
    return outcome.reason === 'not_found' ? respond({ error: NOT_FOUND }, 404) : respond({ error: 'no_setup_needed' }, 409);
  });
}
