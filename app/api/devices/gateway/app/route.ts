import type { NextRequest } from 'next/server';
import { deviceApp } from '@/lib/brick-device/apps';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/** POST { token, id, revision } → { id, revision, bytes, sha256, engine, source }. One app's text, when the link, the owner,
 * the seat and the revision still hold. Gateway only. */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'app', async (body) => answerOf(await deviceApp(body.token, body.id, body.revision)));
}
