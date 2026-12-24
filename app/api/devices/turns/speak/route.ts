import { NextRequest } from 'next/server';
import { answer, failed } from '@/lib/brick-device/http';
import { claimSpeech } from '@/lib/brick-device/turns';
import { requireServiceToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

/**
 * POST { turnId } → { speak }. The one time a turn's answer may be made into sound.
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
    return answer({ speak: await claimSpeech(body?.turnId) });
  } catch (error) {
    return failed('turn speak', error);
  }
}
