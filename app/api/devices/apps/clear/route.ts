import { NextRequest } from 'next/server';
import { clearApp } from '@/lib/brick-device/apps';
import { botRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/**
 * POST { botId, userUuid, appId, deviceId } → {}. The owner tapped to erase what an app has saved on that device. The bot
 * server asks this on the tap alone, never on words.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  return botRoute(request, 'app clear', (body) => clearApp(body as Parameters<typeof clearApp>[0]));
}
