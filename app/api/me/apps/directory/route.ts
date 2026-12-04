import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { adapterIsOn } from '@/lib/app-adapter';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { directoryPage, PAGE_MAX } from '@/lib/provider-apps/directory';
import { GROUP_KEYS } from '@/lib/provider-apps/groups';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';
const Q_MAX = 100;

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/directory?q=&group=&cursor=&limit= - every App there is, a page at a time: { total, apps: [{ key, name, blurb, groups,
 * connect, logo, actions, connectionId, asked }], nextCursor }. `connect` is none, signIn, key or setup. `logo` is an address on Orbit (or
 * null). Without `q`: the most connected in Universe first, then the provider's own order. 404 while the adapter is off.
 */
export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'listing the Apps', async (user, respond) => {
    if (!adapterIsOn()) return respond({ error: NOT_FOUND }, 404);
    const params = request.nextUrl.searchParams;
    const q = params.get('q') ?? '';
    const group = params.get('group') ?? '';
    const limitText = params.get('limit');
    const limit = limitText === null ? undefined : Number(limitText);
    if (q.length > Q_MAX || (group && !GROUP_KEYS.includes(group)) || (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX))) return respond({ error: 'Invalid input data' }, 400);
    return respond(await directoryPage({ ownerId: user.id, q, group: group || undefined, cursor: params.get('cursor'), limit }));
  });
}
