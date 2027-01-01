import type { NextRequest } from 'next/server';
import { appEnded } from '@/lib/brick-device/apps';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/** POST { token, id, revision, reason, line } → {}. An app stopped on the device. Gateway only. */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'app ended', async (body) => answerOf(await appEnded(body.token, body.id, body.revision, body.reason, body.line)));
}
