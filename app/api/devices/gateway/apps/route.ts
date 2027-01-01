import type { NextRequest } from 'next/server';
import { deviceApps } from '@/lib/brick-device/apps';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/** POST { token, engine? } → { rev, apps: [{ id, revision, name, symbol, seat, bytes, sha256, engine, uses, look }] }. The apps
 * a device keeps; `engine` is what the board said it runs. Gateway only. */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'app list', async (body) => answerOf(await deviceApps(body.token, body.engine)));
}
