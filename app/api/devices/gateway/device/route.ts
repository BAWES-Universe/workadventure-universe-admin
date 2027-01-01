import type { NextRequest } from 'next/server';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { deviceByToken } from '@/lib/brick-device/tokens';

export const runtime = 'nodejs';

/**
 * POST { token } → { name, linkNumber, seats, appsRev }, and the device counts as heard from. A token that has run out, or was
 * made before a disconnect or a Brick leaving, gets the one refusal. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'device', async (body) => answerOf(await deviceByToken(body.token)));
}
