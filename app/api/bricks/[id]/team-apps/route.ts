import type { NextRequest } from 'next/server';
import { safeReturnUrl } from '@/lib/app-adapter/return-url';
import { teamEndpoint, teamOptions } from '@/lib/brick-team-api';
import { teamApps } from '@/lib/brick-team-apps';

export const runtime = 'nodejs';
export const OPTIONS = teamOptions;
export const GET = teamEndpoint('play', teamApps);
export function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return teamEndpoint('play', (botId, actor, body) =>
    teamApps(botId, actor, body, (url) => safeReturnUrl(request, url, '/')),
  )(request, context);
}
