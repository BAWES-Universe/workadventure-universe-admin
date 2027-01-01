import type { NextRequest } from 'next/server';
import { appBack } from '@/lib/brick-device/apps';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/** POST { token, id, revision } → {} or { reason: 'no-version-before' }. The owner tapped the old version on the device. Gateway only. */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'app back', async (body) => answerOf(await appBack(body.token, body.id, body.revision)));
}
