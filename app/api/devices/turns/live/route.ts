import { NextRequest } from 'next/server';
import { answer, failed } from '@/lib/brick-device/http';
import { turnStillOn } from '@/lib/brick-device/turns';
import { requireServiceToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

/**
 * POST { turnId } → { live }. The bot server asks before each step of a turn it is working on. False once the device
 * was disconnected, or its seat or the Brick changed.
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
    const body = (await request.json().catch(() => null)) as { turnId?: unknown } | null;
    return answer({ live: await turnStillOn(body?.turnId) });
  } catch (error) {
    return failed('turn live', error);
  }
}
