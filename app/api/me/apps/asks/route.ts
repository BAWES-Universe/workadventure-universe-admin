import { NextRequest } from 'next/server';
import { NOT_FOUND } from '@/lib/app-connections';
import { adapterIsOn } from '@/lib/app-adapter';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { myAsks } from '@/lib/provider-apps/asks';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';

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
