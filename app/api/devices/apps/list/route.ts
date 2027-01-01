import { NextRequest } from 'next/server';
import { listApps } from '@/lib/brick-device/apps';
import { botRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/**
 * POST { botId, userUuid } → { apps, devices }. This Brick's apps for its owner, why one last stopped, and the devices that
 * have the Brick.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  return botRoute(request, 'app list', (body) => listApps(body as Parameters<typeof listApps>[0]));
}
