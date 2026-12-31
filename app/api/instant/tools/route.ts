import { NextRequest } from 'next/server';
import { json, preflight, serviceRoute } from '@/lib/bot-action-api';
import { offeredInstantTools } from '@/lib/instant/tools';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

/**
 * GET /api/instant/tools?botId= - the Instant tools this Brick may be offered right now (only for Apps its owner switched on for it; none otherwise), with their input schemas. Empty while Instant cannot
 * really run (limits not set, paused, no credit source, provider off): a tool is never offered that would be refused.
 * With `&team=<who asked>` the list is for that person in the Brick's team chat: their credit, and nobody's own Apps.
 * Auth: BOT_SERVICE_TOKEN.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  return serviceRoute(request, 'listing Instant tools', async () => json(request, await offeredInstantTools(searchParams.get('botId'), searchParams.get('team'))));
}
