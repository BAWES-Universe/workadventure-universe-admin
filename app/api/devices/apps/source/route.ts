import { NextRequest } from 'next/server';
import { appSource } from '@/lib/brick-device/apps';
import { botRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/**
 * POST { botId, userUuid, appId } → { revision, name, symbol, source, engine, uses, look }. The current text of an app, for
 * its own Brick to change or mend.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  return botRoute(request, 'app source', (body) => appSource(body as Parameters<typeof appSource>[0]));
}
