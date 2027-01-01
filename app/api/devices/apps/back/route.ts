import { NextRequest } from 'next/server';
import { backApp } from '@/lib/brick-device/apps';
import { botRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/**
 * POST { botId, userUuid, appId } → { revision } or { reason: 'no-version-before' }. Brings the version before back.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  return botRoute(request, 'app back', (body) => backApp(body as Parameters<typeof backApp>[0]));
}
