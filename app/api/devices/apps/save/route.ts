import { NextRequest } from 'next/server';
import { saveApp } from '@/lib/brick-device/apps';
import { botRoute } from '@/lib/brick-device/http';

export const runtime = 'nodejs';

/**
 * POST { botId, userUuid, appId?, turnId?, name, symbol, source, engine, uses?, look } → { appId, revision, placed, full } or
 * { reason: 'no-device' | 'needs-update' | 'symbol-taken' }. A new app, or a new revision of one, for the owner of the Brick.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  return botRoute(request, 'app save', (body) => saveApp(body as Parameters<typeof saveApp>[0]));
}
