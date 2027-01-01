import type { NextRequest } from 'next/server';
import { answerOf, gatewayRoute } from '@/lib/brick-device/http';
import { startTurn } from '@/lib/brick-device/turns';

export const runtime = 'nodejs';

/**
 * POST { token, seat, turn, contentHash, seconds } → { ticket, expiresAt, longestSeconds }, or { reason, longestSeconds }
 * when the turn can't start (no-brick, too-long, failed). One ticket: single use, 60 seconds. Never an owner's or a
 * Brick's id. 401 only when the token is no good, as for `device`. Gateway only.
 */
export async function POST(request: NextRequest) {
  return gatewayRoute(request, 'turn', async (body) =>
    answerOf(await startTurn({ token: body.token, seat: body.seat, turn: body.turn, contentHash: body.contentHash, seconds: body.seconds })),
  );
}
