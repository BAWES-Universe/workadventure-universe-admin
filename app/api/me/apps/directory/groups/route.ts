import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { adapterIsOn } from '@/lib/app-adapter';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { directoryGroups } from '@/lib/provider-apps/directory';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/** GET /api/me/apps/directory/groups - { total, groups: [{ key, name, count }], popular: [the same card as the directory, 12 at most] }. */
export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'listing the groups of Apps', async (user, respond) => {
    if (!adapterIsOn()) return respond({ error: NOT_FOUND }, 404);
    return respond(await directoryGroups(user.id));
  });
}
