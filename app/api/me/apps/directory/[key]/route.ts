import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { adapterIsOn } from '@/lib/app-adapter';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { directoryDetail } from '@/lib/provider-apps/detail';
import { isAppKey } from '@/lib/provider-apps/key';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';
type Params = { params: Promise<{ key: string }> };

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/directory/:key - one App's page: its card, `description`, `actionsByHeading` ({ looksUp, makesNew, changesThings,
 * deletesOrSends } counts, or null while the list is not read yet), the first `sampleActions`, and for an App connected with the person's
 * own key, `keyFields` ([{ name, label, secret, required, hint }]) and `guideUrl`. Never waits on a slow read.
 * `?actions=all` ("See all") adds `allActions` ([{ name, heading }], plain words, the provider's order; null while the list is not read yet)
 * and `cut` (true when the App has more than the 500 given).
 */
export async function GET(request: NextRequest, { params }: Params) {
  return appsRoute(request, METHODS, 'reading an App', async (user, respond) => {
    if (!adapterIsOn()) return respond({ error: NOT_FOUND }, 404);
    const { key } = await params;
    const detail = isAppKey(key) ? await directoryDetail(user.id, key, { all: request.nextUrl.searchParams.get('actions') === 'all' }) : null;
    if (!detail) return respond({ error: NOT_FOUND }, 404);
    return respond(detail);
  });
}
