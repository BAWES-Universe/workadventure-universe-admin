import { NextRequest } from 'next/server';
import { placeApp } from '@/lib/brick-device/apps';
import { botRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/**
 * POST { botId, userUuid, appId, deviceId, on, take? } → {} or { reason: 'needs-update' | 'full' | 'symbol-taken' }. Puts an
 * app on a device or takes it off; `take` comes off first.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  return botRoute(request, 'app place', (body) => placeApp(body as Parameters<typeof placeApp>[0]));
}
