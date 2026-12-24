import { NextRequest } from 'next/server';
import { answer, answerOf, failed, refuse } from '@/lib/brick-device/http';
import { badRequest } from '@/lib/brick-device/errors';
import { redeemTicket } from '@/lib/brick-device/turns';
import { requireServiceToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

/**
 * POST { ticket } → { person: { uuid, name, matrixUserId }, botId, deviceId, turnId, contentHash, seconds,
 * defaultVoice }. The bot server takes a turn the gateway handed it. One use: a second ask, a late one or one after the
 * link or the Brick changed is 404.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
  } catch {
    return answer({ error: 'Unauthorized' }, 401);
  }
  try {
    const body = (await request.json().catch(() => null)) as { ticket?: unknown } | null;
    if (!body || typeof body !== 'object') return refuse(badRequest);
    const turn = await redeemTicket(body.ticket);
    return turn ? answerOf(turn) : answer({ error: 'Refused' }, 404);
  } catch (error) {
    return failed('turn redeem', error);
  }
}
