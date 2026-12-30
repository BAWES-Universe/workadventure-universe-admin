import type { NextRequest } from 'next/server';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { turnLive } from '@/lib/brick-device/turns';

export const runtime = 'nodejs';

/**
 * POST { token, turn } → { live }: whether anything of this turn may still be sent to the device. Asked before every
 * caption, sound and state. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'turn-live', async (body) => answerOf(await turnLive({ token: body.token, turn: body.turn })));
}
