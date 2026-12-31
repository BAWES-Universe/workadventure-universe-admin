import { NextRequest } from 'next/server';
import { answer, failed } from '@/lib/brick-device/http';
import { claimSpeech } from '@/lib/brick-device/turns';
import { requireServiceToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

/**
 * POST { turnId, claim, seconds, payer } → { speak }. The one time a turn's answer may be made into sound; `claim` is the
 * bot server's name for this ask, `seconds` the longest the sound may take and `payer` whose key makes it.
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
    const body = (await request.json().catch(() => null)) as { turnId?: unknown; claim?: unknown; seconds?: unknown; payer?: unknown } | null;
    return answer({ speak: await claimSpeech({ turnId: body?.turnId, claim: body?.claim, seconds: body?.seconds, payer: body?.payer }) });
  } catch (error) {
    return failed('turn speak', error);
  }
}
